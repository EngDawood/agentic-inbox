// Run with: pnpm test
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { CHAT, MAILFLARE, button, startBot } from "./harness.mjs";

const BOX = "mbx_1";
const identities = ["me@one.test", "me@two.test", "hello@two.test"].map((email) => ({ id: `${BOX}~${email}`, email }));

let bot;
let emails; // id -> JMAP Email, the fake server's state
let sent;
let faults;
let requests;

function email(id, overrides = {}) {
	const { html = "<p>Body</p>", text = "", ...rest } = overrides;
	emails.set(id, {
		id, mailboxIds: { [`${BOX}~inbox`]: true }, keywords: {},
		from: [{ name: "Ann", email: "ann@x.test" }], to: [{ name: null, email: "hello@two.test" }], cc: null, replyTo: null,
		subject: "Hello", receivedAt: "2026-01-02T03:04:05Z", messageId: ["m1@x.test"], references: ["m0@x.test"], attachments: [],
		htmlBody: [html ? { partId: "2", type: "text/html" } : { partId: "1", type: "text/plain" }],
		textBody: [{ partId: "1", type: "text/plain" }],
		bodyValues: { 1: { value: text }, 2: { value: html } },
		...rest,
	});
	return id;
}

/** The part of Mailflare's JMAP server the bot uses. */
async function mailflare(request, Response) {
	requests.push(new URL(request.url).pathname);
	if (faults.status) return new Response("no", { status: faults.status });
	assert.equal(request.url, `${MAILFLARE}/jmap/api`);
	assert.equal(request.headers.get("authorization"), "Bearer app-password");
	const { methodCalls } = await request.json();
	const results = {};
	const run = {
		"Mailbox/get": () => ({ list: ["inbox", "sent"].map((role) => ({ id: `${BOX}~${role}`, role })) }),
		"Identity/get": () => ({ list: identities }),
		"Email/get": ({ ids, "#ids": ref }) => {
			const wanted = ids ?? results[ref.resultOf].ids;
			return { list: wanted.map((id) => emails.get(id)).filter(Boolean), notFound: [] };
		},
		"Email/query": ({ filter, position, limit }) => ({
			ids: [...emails.values()]
				.filter((item) => item.mailboxIds[filter.inMailbox] && (!filter.from || item.from[0].email.includes(filter.from)))
				.slice(position, position + limit).map((item) => item.id),
		}),
		"Email/set": ({ create, update, destroy }) => {
			const result = { created: {}, notCreated: {}, notUpdated: {} };
			if (create) {
				sent.push(create.draft);
				result.created.draft = { id: "draft1" };
			}
			for (const [id, patch] of Object.entries(update ?? {})) {
				const target = emails.get(id);
				if (!target) { result.notUpdated[id] = { type: "notFound" }; continue; }
				for (const [key, value] of Object.entries(patch)) {
					if (key.startsWith("keywords/")) target.keywords[key.slice(9)] = value;
					else target[key] = value;
				}
			}
			if (destroy) sent.push({ destroyed: destroy });
			return result;
		},
		"EmailSubmission/set": ({ create }) => {
			if (faults.submission) return { notCreated: { send: { type: "forbidden", description: faults.submission } } };
			sent.at(-1).identityId = create.send.identityId;
			return { created: { send: { id: "s1" } } };
		},
	};
	return Response.json({
		methodResponses: methodCalls.map(([name, args, id]) => [name, (results[id] = run[name](args)), id]),
	});
}

before(async () => { bot = await startBot((...args) => mailflare(...args)); });
after(() => bot?.stop());
beforeEach(async () => {
	emails = new Map(); sent = []; faults = {}; requests = [];
	bot.telegram.length = 0; bot.faults.telegram = null;
	const bucket = await bot.mf.getR2Bucket("BUCKET");
	for (const { key } of (await bucket.list()).objects) await bucket.delete(key);
});

/** Deliver a new mail and return its card. */
async function notify(id, to = "hello@two.test") {
	assert.equal((await bot.inbound({ messageId: id, from: "ann@x.test", to, subject: "Hello" })).status, 200);
	return { card: bot.last("sendMessage"), id: bot.lastId() };
}

test("a Mailflare delivery needs a valid signature", async () => {
	email("e1");
	const event = { type: "message.inbound", data: { messageId: "e1" } };
	assert.equal((await bot.deliver(event, "wrong")).status, 403);
	assert.equal((await bot.post("/mailflare/webhook", JSON.stringify(event), {})).status, 403);
	assert.deepEqual([bot.telegram.length, requests.length], [0, 0]);
});

test("Mailflare's test delivery connects Telegram, and other events are ignored", async () => {
	await bot.deliver({ type: "message.inbound", test: true, data: { messageId: "test" } });
	assert.deepEqual(bot.last("setWebhook"), {
		method: "setWebhook", url: "https://bot.test/telegram/webhook", secret_token: "tg-secret", allowed_updates: ["message", "callback_query"],
	});
	assert.match(bot.last("sendMessage").text, /connected/);
	const before = bot.telegram.length;
	await bot.deliver({ type: "message.sent", data: { messageId: "e1" } });
	assert.equal(bot.telegram.length, before);
});

test("new mail is announced once, however often it is delivered", async () => {
	const { card } = await notify(email("e1", { attachments: [{ disposition: "attachment" }, { disposition: "inline" }] }));
	assert.equal(card.chat_id, String(CHAT));
	assert.match(card.text, /Ann &lt;ann@x\.test&gt;[\s\S]*hello@two\.test[\s\S]*Body/);
	assert.equal(card.reply_markup.inline_keyboard.flat().find((item) => item.url).url, `${MAILFLARE}/inbox/e1`);
	await Promise.all([bot.inbound({ messageId: "e1" }), bot.inbound({ messageId: "e1" })]);
	assert.equal(bot.telegram.length, 1);
});

test("a notification Telegram refused is announced on the retry", async () => {
	email("e1");
	bot.faults.telegram = "sendMessage";
	assert.equal((await bot.inbound({ messageId: "e1" })).status, 500);
	bot.faults.telegram = null;
	await notify("e1");
	assert.equal(bot.telegram.length, 1);
});

test("text-only mail keeps its line breaks and angle brackets", async () => {
	const { card } = await notify(email("e1", { html: "", text: "if a < b\nthen c" }));
	assert.match(card.text, /if a &lt; b\nthen c/);
});

test("mail in a mailbox the app password cannot read is still announced", async () => {
	const { card } = await notify("hidden");
	assert.match(card.text, /can't read this mailbox/);
});

test("Telegram updates need the secret and an allowed chat", async () => {
	const { card, id } = await notify(email("e1"));
	const calls = requests.length;
	const tap = { callback_query: { id: "1", data: button(card, "Archive"), message: { message_id: id, chat: { id: CHAT } } } };
	assert.equal((await bot.update(tap, "wrong")).status, 403);
	await bot.tap(button(card, "Archive"), id, 666);
	await bot.say("/send", undefined, 666);
	await bot.say("a reply", id, 666);
	assert.equal(requests.length, calls);
	assert.deepEqual(emails.get("e1").mailboxIds, { [`${BOX}~inbox`]: true });
});

test("the buttons mark read, star, show, summarise and archive", async () => {
	const { card, id } = await notify(email("e1"));
	await bot.tap(button(card, "Mark read"), id);
	await bot.tap(button(card, "Star"), id);
	assert.deepEqual(emails.get("e1").keywords, { $seen: true, $flagged: true });
	await bot.tap(button(card, "Full body"), id);
	assert.match(bot.last("sendMessage").text, /Body/);
	await bot.tap(button(card, "AI summary"), id);
	assert.match(bot.last("editMessageText").text, /summary of/);
	await bot.tap(button(bot.last("editMessageText"), "Back"), id);
	assert.match(bot.last("editMessageText").text, /New email/);
	await bot.tap(button(card, "Archive"), id);
	assert.deepEqual(emails.get("e1").mailboxIds, { [`${BOX}~archive`]: true });
	assert.equal(bot.last("deleteMessage").message_id, id);
});

test("a failed button tells the user", async () => {
	const { card, id } = await notify(email("e1"));
	faults.status = 401;
	await bot.tap(button(card, "Star"), id);
	assert.match(bot.last("sendMessage").text, /refused the app password/);
});

test("a reply goes to the sender, in the thread, from the address that was written to", async () => {
	const { id } = await notify(email("e1"));
	await bot.say("Thanks <Ann>", id);
	const [draft] = sent;
	assert.equal(draft.identityId, `${BOX}~hello@two.test`);
	assert.deepEqual([draft.from[0].email, draft.to, draft.subject], ["hello@two.test", [{ name: null, email: "ann@x.test" }], "Re: Hello"]);
	assert.deepEqual([draft.inReplyTo, draft.references], [["m1@x.test"], ["m0@x.test", "m1@x.test"]]);
	assert.match(draft.bodyValues.html.value, /Thanks &lt;Ann&gt;[\s\S]*Body/);
	assert.equal(emails.get("e1").keywords.$seen, true);
	assert.match(bot.last("sendMessage").text, /Replied to ann@x\.test from hello@two\.test/);
});

test("mail caught by a catch-all is answered from an address on the same domain, and the card says so", async () => {
	const { card, id } = await notify(email("e1", { replyTo: [{ name: null, email: "desk@x.test" }] }), "sales@two.test");
	assert.match(card.text, /goes out from me@two\.test/);
	await bot.say("Hi", id);
	assert.deepEqual([sent[0].from[0].email, sent[0].to[0].email], ["me@two.test", "desk@x.test"]);
});

test("a reply Mailflare refuses is reported and leaves no draft behind", async () => {
	const { id } = await notify(email("e1"));
	faults.submission = "Sending is off for this domain";
	await bot.say("Hi", id);
	assert.match(bot.last("sendMessage").text, /Not sent: Sending is off/);
	assert.deepEqual(sent.at(-1), { destroyed: ["draft1"] });
});

test("/send walks through a new email and sends it once", async () => {
	await bot.say("/send");
	await bot.tap(button(bot.last("sendMessage"), "me@two.test"), bot.lastId());
	await bot.say("not an address");
	await bot.say("a@x.test, b@x.test");
	await bot.say("Subject");
	await bot.say("Line 1\nLine 2");
	const preview = bot.last("sendMessage");
	const id = bot.lastId();
	assert.match(preview.text, /me@two\.test[\s\S]*a@x\.test, b@x\.test[\s\S]*Subject[\s\S]*Line 1\nLine 2/);
	await bot.tap(button(preview, "Send"), id);
	await bot.tap(button(preview, "Send"), id);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].to.map((to) => to.email), ["a@x.test", "b@x.test"]);
	assert.equal(sent[0].bodyValues.text.value, "Line 1\nLine 2");
});

test("/send refuses an address Mailflare cannot send from, and a refused send can be retried", async () => {
	await bot.say("/send");
	await bot.say("someone@else.test");
	assert.match(bot.last("sendMessage").text, /can't send as someone@else\.test/);
	for (const text of ["me@one.test", "a@x.test", "S", "B"]) await bot.say(text);
	const [preview, id] = [bot.last("sendMessage"), bot.lastId()];
	faults.submission = "Daily limit";
	await bot.tap(button(preview, "Send"), id);
	assert.match(bot.last("sendMessage").text, /Daily limit[\s\S]*retry/);
	faults = {};
	await bot.tap(button(preview, "Send"), id);
	assert.equal(sent.at(-1).identityId, `${BOX}~me@one.test`);
});

test("Forward sends the original and warns that attachments stay behind", async () => {
	const { card, id } = await notify(email("e1", { attachments: [{ disposition: "attachment" }] }));
	await bot.tap(button(card, "Forward"), id);
	await bot.say("carl@z.test");
	const preview = bot.last("sendMessage");
	assert.match(preview.text, /attachment is not forwarded/);
	await bot.tap(button(preview, "Send"), bot.lastId());
	assert.equal(sent[0].subject, "Fwd: Hello");
	assert.match(sent[0].bodyValues.text.value, /Forwarded message[\s\S]*From: ann@x\.test[\s\S]*Body/);
});

test("blocking moves that sender's mail to Spam, exactly, and silences new mail", async () => {
	const { card, id } = await notify(email("e1"));
	for (let i = 0; i < 250; i++) email(`old${i}`);
	email("other", { from: [{ name: null, email: "joann@x.test" }] });
	await bot.tap(button(card, "Block"), id);
	assert.match(bot.last("answerCallbackQuery").text, /251 moved/);
	assert.deepEqual(emails.get("old249").mailboxIds, { [`${BOX}~junk`]: true });
	assert.deepEqual(emails.get("other").mailboxIds, { [`${BOX}~inbox`]: true });

	const before = bot.telegram.length;
	await notify(email("e2"));
	assert.equal(bot.telegram.length, before);
	assert.deepEqual(emails.get("e2").mailboxIds, { [`${BOX}~junk`]: true });

	await bot.say("/unblock ann@x.test");
	await notify(email("e3"));
	assert.match(bot.last("sendMessage").text, /New email/);
});

test("/senders ranks senders and blocks the one tapped", async () => {
	email("a1"); email("a2"); email("b1", { from: [{ name: null, email: "bob@x.test" }] });
	await bot.say("/senders 7");
	const list = bot.last("sendMessage");
	assert.match(list.text, /1\. <code>ann@x\.test<\/code>: 2 emails[\s\S]*2\. <code>bob@x\.test<\/code>: 1 email\b(?!s)/);
	await bot.tap(button(list, "ann@x.test"), bot.lastId());
	assert.deepEqual(emails.get("a2").mailboxIds, { [`${BOX}~junk`]: true });
	assert.deepEqual(emails.get("b1").mailboxIds, { [`${BOX}~inbox`]: true });
});
