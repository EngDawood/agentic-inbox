/**
 * New mail: Mailflare's `message.inbound` webhook in, a Telegram card out.
 *
 * Mailflare retries a delivery that does not answer 2xx, so failures here are
 * reported as 500 and a marker per email keeps a retry from alerting twice.
 */

import { isBlocked } from "./blocklist.ts";
import { htmlBody } from "./content.ts";
import { getEmailAndIdentities, moveToSpam, openUrl, pickReplyIdentity } from "./mailflare.ts";
import {
	buildEmailKeyboard,
	formatNewEmailMessage,
	getTelegramConfig,
	notifyChatId,
	putMessageRef,
	sendMessage,
	setMyCommands,
	setWebhook,
	timingSafeEqual,
} from "./telegram.ts";
import type { Env } from "./types.ts";

interface InboundEvent {
	type: string;
	/** Set on "Send test" from Mailflare's webhook page. */
	test?: boolean;
	data?: { messageId?: string; from?: string; to?: string; subject?: string };
}

export async function handleMailflareWebhook(request: Request, env: Env): Promise<Response> {
	const secret = env.MAILFLARE_WEBHOOK_SECRET?.trim();
	const config = getTelegramConfig(env);
	const telegramSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
	const chatId = config ? notifyChatId(config) : "";
	if (!secret || !telegramSecret || !config || !chatId) {
		console.error("Mailflare webhook rejected: the bot's secrets are not all set");
		return Response.json({ error: "The bot is not configured" }, { status: 503 });
	}

	const body = await request.text();
	const signature = request.headers.get("x-email-platform-signature") ?? "";
	if (!timingSafeEqual(signature, await hmacHex(secret, body))) {
		return Response.json({ error: "Invalid signature" }, { status: 403 });
	}

	const event = JSON.parse(body) as InboundEvent;
	if (event.type !== "message.inbound") return Response.json({ ok: true, ignored: event.type });
	if (event.test) {
		// "Send test" doubles as setup: it is signed, and this request's address is the bot's own.
		await setWebhook(config, new URL("/telegram/webhook", request.url).href, telegramSecret);
		await setMyCommands(config);
		await sendMessage(config, { chatId, text: "✅ <b>Mailflare is connected.</b> New mail will arrive here. Send /help to see what I can do." });
		return Response.json({ ok: true });
	}
	const emailId = event.data?.messageId;
	if (!emailId) return Response.json({ error: "messageId is missing" }, { status: 400 });

	const marker = `telegram/notified/${emailId}`;
	// R2 writes only when the key is new, so two overlapping deliveries cannot both pass.
	const claimed = await env.BUCKET.put(marker, "", { onlyIf: new Headers({ "If-None-Match": "*" }) });
	if (!claimed) return Response.json({ ok: true, duplicate: true });

	try {
		await notify(env, event.data!, emailId);
	} catch (e) {
		await env.BUCKET.delete(marker);
		console.error("Telegram notification failed:", (e as Error).message);
		return Response.json({ error: "Notification failed" }, { status: 500 });
	}
	return Response.json({ ok: true });
}

async function notify(env: Env, data: NonNullable<InboundEvent["data"]>, emailId: string): Promise<void> {
	const config = getTelegramConfig(env)!;
	const chatId = notifyChatId(config);
	const { email, identities } = await getEmailAndIdentities(env, emailId);

	if (!email) {
		// The app password is limited to the mailboxes picked when it was made. Still say that mail came.
		const text = formatNewEmailMessage({
			sender: data.from ?? "", recipient: data.to ?? "", subject: data.subject ?? "", bodyHtml: "", attachmentCount: 0,
		});
		await sendMessage(config, {
			chatId,
			text: text.replace(/<i>.*<\/i>$/, "<i>The bot's app password can't read this mailbox. Make a new one in Mailflare that includes it.</i>"),
			replyMarkup: { inline_keyboard: [[{ text: "🔗 Open", url: openUrl(env, emailId) }]] },
		});
		return;
	}

	const sender = email.from?.email ?? data.from ?? "";
	if (await isBlocked(env.BUCKET, sender)) {
		await moveToSpam(env, email.mailboxId, [emailId]);
		return;
	}

	const recipient = data.to ?? email.to[0]?.email ?? "";
	const replyFrom = pickReplyIdentity(identities, email.mailboxId, [recipient])?.email;
	const sent = await sendMessage(config, {
		chatId,
		text: formatNewEmailMessage({
			sender: email.from?.name ? `${email.from.name} <${sender}>` : sender,
			recipient,
			subject: email.subject,
			bodyHtml: htmlBody(email),
			attachmentCount: email.attachmentCount,
			replyFrom: replyFrom && replyFrom.toLowerCase() !== recipient.toLowerCase() ? replyFrom : undefined,
		}),
		replyMarkup: buildEmailKeyboard(openUrl(env, emailId)),
	});
	// The card is out: failing now would send it a second time on the retry.
	await putMessageRef(env.BUCKET, chatId, sent.message_id, {
		mailboxId: email.mailboxId, emailId, recipient, subject: email.subject, sender,
	}).catch((e) => console.error("Telegram message ref not saved:", (e as Error).message));
}

async function hmacHex(secret: string, body: string): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
	return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
