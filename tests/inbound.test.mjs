// Runs the real inbound handler, mailbox and agent Durable Objects in workerd.
// Run with: pnpm test
import assert from "node:assert/strict";
import { builtinModules, createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

// esbuild and miniflare ship with wrangler, so no extra dependencies are needed.
const wranglerRequire = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
const { build } = wranglerRequire("esbuild");
const { Miniflare } = wranglerRequire("miniflare");

// CommonJS dependencies call require("path"); route those through an ES import workerd can load.
const nodeBuiltins = {
	name: "node-builtins",
	setup({ onResolve, onLoad }) {
		onResolve({ filter: new RegExp(`^(node:)?(${builtinModules.join("|")})$`) }, ({ path, kind }) =>
			kind === "require-call"
				? { path: path.replace(/^node:/, ""), namespace: "node-builtin" }
				: { path: `node:${path.replace(/^node:/, "")}`, external: true });
		onLoad({ filter: /.*/, namespace: "node-builtin" }, ({ path }) => ({
			contents: `import mod from "node:${path}"; module.exports = mod;`,
		}));
	},
};

const fixture = `
import { receiveEmail } from "./workers/index.ts";
import { MailboxDO } from "./workers/durableObject/index.ts";
import { EmailAgent } from "./workers/agent/index.ts";
import { isPromptInjection } from "./workers/lib/ai.ts";

export class TestMailbox extends MailboxDO {
  rows() { return [...this.ctx.storage.sql.exec("SELECT * FROM emails ORDER BY date")]; }
}
export class TestAgent extends EmailAgent {
  // The stub model flags every email, so an enabled agent runs up to the scanner and stops.
  constructor(ctx, env) { super(ctx, { ...env, AI: { run: async () => ({ response: "YES" }) } }); }
  async handleNewEmail(data) {
    const result = await super.handleNewEmail(data);
    await this.env.BUCKET.put("agent-ran/" + this.name, JSON.stringify(result ?? { status: "ran" }));
    return result;
  }
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const box = url.searchParams.get("box");
    const stub = box && env.MAILBOX.get(env.MAILBOX.idFromName(box));
    switch (url.pathname) {
      case "/mailbox":
        await env.BUCKET.put("mailboxes/" + box + ".json", await request.text() || "{}");
        return Response.json(null);
      case "/receive": {
        const raw = await request.arrayBuffer();
        const pending = [];
        await receiveEmail({ raw: new Response(raw).body, rawSize: raw.byteLength, to: url.searchParams.get("to") ?? undefined },
          env, { waitUntil: (p) => pending.push(p) });
        await Promise.all(pending);
        return Response.json(null);
      }
      case "/seed": {
        const { folder, ...email } = await request.json();
        return Response.json(await stub.createEmail(folder, email, []));
      }
      case "/rows": return Response.json(await stub.rows());
      case "/limit": return Response.json(await stub.checkSendRateLimit());
      case "/search": {
        const options = await request.json();
        const rows = await stub.searchEmails(options);
        return Response.json({ ids: rows.map((r) => r.id), total: await stub.countSearchResults(options) });
      }
      case "/agent-ran": return Response.json(await (await env.BUCKET.get("agent-ran/" + box))?.json() ?? null);
      case "/scan": {
        const answer = await request.json();
        return Response.json(await isPromptInjection({ run: async () => answer }, "A perfectly long enough email body."));
      }
    }
    return new Response("not found", { status: 404 });
  },
};
`;

const CATCHALL = "inbox@example.com";
let runtime;

async function call(path, params = {}, body = "") {
	const response = await runtime.dispatchFetch(`http://localhost${path}?${new URLSearchParams(params)}`, { method: "POST", body });
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text);
}
const mailbox = (box, settings = {}) => call("/mailbox", { box }, JSON.stringify(settings));
const rows = (box) => call("/rows", { box });
const receive = (raw, to) => call("/receive", to ? { to } : {}, raw);
const search = (box, options) => call("/search", { box }, JSON.stringify(options));
const seed = (box, email) => call("/seed", { box }, JSON.stringify({
	folder: "inbox", subject: "Seed", sender: "someone@example.net", recipient: box,
	date: new Date().toISOString(), body: "Body", ...email,
}));
const mail = ({ id, to, subject = id, headers = [] }) => [
	"From: sender@example.net", ...(to ? [`To: ${to}`] : []), `Subject: ${subject}`,
	`Message-ID: <${id}>`, ...headers, "Content-Type: text/plain; charset=utf-8", "", "Hello there.",
].join("\r\n");

before(async () => {
	const bundle = await build({
		stdin: { contents: fixture, resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
		bundle: true, write: false, format: "esm", target: "es2022", logLevel: "error",
		conditions: ["workerd", "worker", "browser"],
		external: ["cloudflare:*"], plugins: [nodeBuiltins],
	});
	runtime = new Miniflare({
		modules: true, script: bundle.outputFiles[0].text,
		compatibilityDate: "2025-11-28", compatibilityFlags: ["nodejs_compat"],
		bindings: { CATCHALL_MAILBOX: `${CATCHALL}, inbox@second.example, inbox@missing.example`, EMAIL_ADDRESSES: [], DOMAINS: "example.com" },
		durableObjects: {
			MAILBOX: { className: "TestMailbox", useSQLite: true },
			EMAIL_AGENT: { className: "TestAgent", useSQLite: true },
		},
		r2Buckets: ["BUCKET"],
	});
	await mailbox(CATCHALL);
});
after(() => runtime?.dispose());

test("mail is routed by envelope recipient", async () => {
	await mailbox("one@example.com");
	await mailbox("two@example.com");

	const both = mail({ id: "both@x", to: "one@example.com, two@example.com" });
	await receive(both, "one@example.com");
	await receive(both, "Two@example.com");
	await receive(mail({ id: "bcc@x", to: "stranger@example.net" }), "two@example.com");
	await receive(mail({ id: "noto@x" }), "two@example.com");

	assert.deepEqual((await rows("one@example.com")).map((r) => r.message_id), ["both@x"]);
	const two = await rows("two@example.com");
	assert.deepEqual(two.map((r) => [r.message_id, r.recipient]), [
		["both@x", "one@example.com, two@example.com"],
		["bcc@x", "stranger@example.net"],
		["noto@x", "two@example.com"],
	]);
	assert.equal((await rows(CATCHALL)).length, 0);
});

test("unknown addresses still reach the catch-all, once per message", async () => {
	const raw = mail({ id: "catch@x", to: "nobody@example.com, noone@example.com" });
	await receive(raw, "nobody@example.com");
	await receive(raw, "noone@example.com");
	await receive(mail({ id: "header-only@x", to: "nobody@example.com" })); // no envelope
	assert.deepEqual((await rows(CATCHALL)).map((r) => r.message_id), ["catch@x", "header-only@x"]);
});

test("each domain uses its own catch-all, falling back to the first", async () => {
	await mailbox("inbox@second.example");
	await receive(mail({ id: "second@x", to: "any@second.example" }), "any@second.example");
	await receive(mail({ id: "missing@x", to: "any@missing.example" }), "any@missing.example");
	assert.deepEqual((await rows("inbox@second.example")).map((r) => r.message_id), ["second@x"]);
	const first = (await rows(CATCHALL)).map((r) => r.message_id);
	assert.ok(first.includes("missing@x") && !first.includes("second@x"));
});

test("the first email to a mailbox reaches its agent", async () => {
	const box = "fresh@example.com";
	await mailbox(box);
	await receive(mail({ id: "first@x", to: box }), box);
	assert.deepEqual(await call("/agent-ran", { box }), { status: "skipped", reason: "auto_draft_disabled" });
});

test("auto-draft only runs when the mailbox enables it", async () => {
	const receiveWith = async (box, settings) => {
		await mailbox(box, settings);
		await receive(mail({ id: `draft-${box}`, to: box }), box);
		return (await call("/agent-ran", { box })).status;
	};
	assert.equal(await receiveWith("unset@example.com", {}), "skipped");
	assert.equal(await receiveWith("off@example.com", { autoDraft: false }), "skipped");
	assert.equal(await receiveWith("on@example.com", { autoDraft: true }), "ran");
});

test("replies join the stored thread", async () => {
	const box = "threads@example.com";
	await mailbox(box);
	await receive(mail({ id: "root@x", to: box }), box);
	await receive(mail({ id: "reply@x", to: box, headers: ["In-Reply-To: <root@x>", "References: <root@x>"] }), box);
	await receive(mail({ id: "late@x", to: box, headers: [`References: <gone@x> ${Array.from({ length: 80 }, (_, i) => `<r${i}@x>`).join(" ")} <reply@x>`] }), box);
	await receive(mail({ id: "orphan@x", to: box, headers: ["In-Reply-To: <unknown@x>"] }), box);
	const [root, reply, late, orphan] = await rows(box);
	assert.equal(root.thread_id, root.id);
	assert.equal(reply.thread_id, root.id);
	assert.equal(late.thread_id, root.id);
	assert.equal(orphan.thread_id, "unknown@x");
});

test("send limits use rolling hour and day windows", async () => {
	const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
	const fill = async (box, count, minutes) => {
		for (let i = 0; i < count; i++) await seed(box, { id: `${box}-${minutes}-${i}`, folder: "sent", date: ago(minutes) });
	};
	await fill("hour@example.com", 25, 61);
	assert.equal(await call("/limit", { box: "hour@example.com" }), null);
	await fill("hour@example.com", 20, 30);
	assert.match(await call("/limit", { box: "hour@example.com" }), /20 emails per hour/);
	await fill("day@example.com", 100, 24 * 60 + 1);
	assert.equal(await call("/limit", { box: "day@example.com" }), null);
	await fill("day@example.com", 100, 120);
	assert.match(await call("/limit", { box: "day@example.com" }), /100 emails per day/);
});

test("search handles long and Arabic terms", async () => {
	const box = "search@example.com";
	const english = "Quarterly infrastructure review for the northern region offices";
	const arabic = "مراجعة البنية التحتية الفصلية لمكاتب المنطقة الشمالية";
	await seed(box, { id: "en", subject: english });
	await seed(box, { id: "ar", body: `<p>${arabic}</p>`, cc: "a_b@example.net" });
	await seed(box, { id: "other", cc: "axb@example.net" });
	assert.deepEqual(await search(box, { query: english.toUpperCase() }), { ids: ["en"], total: 1 });
	assert.deepEqual(await search(box, { subject: english }), { ids: ["en"], total: 1 });
	assert.deepEqual(await search(box, { query: arabic }), { ids: ["ar"], total: 1 });
	assert.deepEqual(await search(box, { to: "a_b@example.net" }), { ids: ["ar"], total: 1 });
	assert.deepEqual(await search(box, { query: arabic, from: "someone@", folder: "inbox" }), { ids: ["ar"], total: 1 });
	assert.equal((await search(box, { query: "x".repeat(200) })).total, 0);
});

test("the injection scanner reads both answer shapes and fails closed", async () => {
	const openai = (content) => ({ choices: [{ message: { content } }] });
	const scan = (answer) => call("/scan", {}, JSON.stringify(answer));
	assert.equal(await scan({ response: "NO" }), false);
	assert.equal(await scan({ response: "YES" }), true);
	assert.equal(await scan(openai("NO")), false);
	assert.equal(await scan(openai("YES")), true);
	assert.equal(await scan(openai(null)), true);
	assert.equal(await scan({}), true);
});
