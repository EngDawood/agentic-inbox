// Runs the bundled bot in workerd with a fake Telegram. esbuild and miniflare ship with wrangler.
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const wranglerRequire = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
const { build } = wranglerRequire("esbuild");
const { Miniflare, Response, convertV4MiniflareOptions } = wranglerRequire("miniflare");

export const CHAT = 42;
export const MAILFLARE = "https://mail.test";

/** `mailflare(request)` answers everything the bot sends to Mailflare. */
export async function startBot(mailflare) {
	const { outputFiles } = await build({
		stdin: {
			// The AI binding is replaced so no test needs a Cloudflare account.
			contents: `import bot from "./src/index.ts";
				export default { fetch: (request, env) => bot.fetch(request, { ...env, AI: { run: async (model, input) => ({ response: "• summary of " + input.messages.at(-1).content.length }) } }) };`,
			resolveDir: fileURLToPath(new URL("..", import.meta.url)),
			loader: "ts",
		},
		bundle: true, write: false, format: "esm", target: "es2022",
	});

	/** Calls the bot made to Telegram, oldest first. */
	const telegram = [];
	const faults = { telegram: null };
	let messageId = 100;
	const mf = new Miniflare(convertV4MiniflareOptions({
		modules: true,
		script: outputFiles[0].text,
		compatibilityDate: "2025-11-28",
		r2Buckets: ["BUCKET"],
		bindings: {
			MAILFLARE_URL: `${MAILFLARE}/`,
			MAILFLARE_APP_PASSWORD: process.env.MAILFLARE_APP_PASSWORD ?? "app-password",
			MAILFLARE_WEBHOOK_SECRET: "whsec",
			TELEGRAM_BOT_TOKEN: "bot-token",
			TELEGRAM_CHAT_ID: String(CHAT),
			TELEGRAM_WEBHOOK_SECRET: "tg-secret",
		},
		async outboundService(request) {
			const url = new URL(request.url);
			if (url.origin === MAILFLARE) return mailflare(request, Response);
			if (url.origin !== "https://api.telegram.org") throw new Error(`Unexpected request to ${url.origin}`);
			const method = url.pathname.split("/").at(-1);
			const body = await request.json();
			if (faults.telegram === method) return Response.json({ ok: false, error_code: 500, description: "down" }, { status: 500 });
			telegram.push({ method, ...body });
			return Response.json({ ok: true, result: { message_id: messageId++, chat: { id: CHAT } } });
		},
	}));

	const post = (path, body, headers) => mf.dispatchFetch(`https://bot.test${path}`, { method: "POST", body, headers });
	const last = (method) => telegram.filter((call) => call.method === method).at(-1);
	let callbackId = 0;
	const update = (payload, secret = "tg-secret") =>
		post("/telegram/webhook", JSON.stringify({ update_id: 1, ...payload }), {
			"content-type": "application/json", "x-telegram-bot-api-secret-token": secret,
		});
	return {
		mf, telegram, faults, last, post, update,
		/** A Mailflare webhook delivery, signed as Mailflare signs it. */
		deliver: (event, secret = "whsec") => {
			const body = JSON.stringify(event);
			return post("/mailflare/webhook", body, { "x-email-platform-signature": createHmac("sha256", secret).update(body).digest("hex") });
		},
		inbound(data) { return this.deliver({ type: "message.inbound", data }); },
		say: (text, replyTo, chat = CHAT) => update({ message: { message_id: 1, chat: { id: chat }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } }),
		tap: (data, id, chat = CHAT) => update({ callback_query: { id: String(callbackId++), data, message: { message_id: id, chat: { id: chat } } } }),
		/** Id of the last message the bot sent. */
		lastId: () => messageId - 1,
		stop: () => mf.dispose(),
	};
}

/** The callback data behind the button whose label contains `label`. */
export function button(call, label) {
	const found = call.reply_markup.inline_keyboard.flat().find((item) => item.text.includes(label));
	if (!found) throw new Error(`No button "${label}"`);
	return found.callback_data;
}
