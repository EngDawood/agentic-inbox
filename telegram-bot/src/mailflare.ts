/**
 * Mailflare client. Everything goes through JMAP (RFC 8620/8621), the public
 * mail API, so the bot needs no change to Mailflare and survives its updates.
 *
 * Mailflare's JMAP mailbox ids read `<mailbox id>~<role>`, and a message sits
 * in exactly one of them.
 */

import type { Env } from "./types.ts";

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
/** Mailflare's limits: 200 objects per get, 100 per set. */
const GET_PAGE = 200;
const SET_PAGE = 100;
/** Upper bound on emails read by one /senders or block command, to stay inside a Worker's request budget. */
const MAX_SCAN = 2000;

export interface Address {
	name: string | null;
	email: string;
}

export interface Email {
	id: string;
	/** Mailflare mailbox id, without the folder role. */
	mailboxId: string;
	from: Address | null;
	to: Address[];
	cc: Address[];
	replyTo: Address[];
	subject: string;
	date: string;
	messageId: string | null;
	references: string[];
	html: string;
	text: string;
	attachmentCount: number;
}

export interface Identity {
	id: string;
	mailboxId: string;
	email: string;
}

export interface OutgoingEmail {
	identity: Identity;
	to: string[];
	subject: string;
	html: string;
	text: string;
	inReplyTo?: string | null;
	references?: string[];
}

type Role = "inbox" | "archive" | "junk";
type Call = [name: string, args: Record<string, unknown>, id: string];
type JmapEmail = Record<string, any>;

/** Delivery was refused or failed. The message is safe to show to the user. */
export class MailflareError extends Error {}

export function mailflareUrl(env: Env): string {
	return env.MAILFLARE_URL.trim().replace(/\/+$/, "");
}

export function openUrl(env: Env, emailId: string): string {
	return `${mailflareUrl(env)}/inbox/${encodeURIComponent(emailId)}`;
}

function ownerOf(jmapMailboxId: string): string {
	return jmapMailboxId.split("~")[0];
}

/** Run JMAP calls in one request and return each result by its call id. Any failed call throws. */
async function jmap(env: Env, calls: Call[]): Promise<Record<string, Record<string, any>>> {
	const response = await fetch(`${mailflareUrl(env)}/jmap/api`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${env.MAILFLARE_APP_PASSWORD.trim()}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ using: USING, methodCalls: calls }),
	});
	if (response.status === 401 || response.status === 403) {
		throw new MailflareError("Mailflare refused the app password. Create a new one and update MAILFLARE_APP_PASSWORD.");
	}
	if (!response.ok) throw new MailflareError(`Mailflare answered ${response.status}`);

	const { methodResponses } = await response.json<{ methodResponses: Call[] }>();
	const results: Record<string, Record<string, any>> = {};
	for (const [name, result, id] of methodResponses) {
		if (name === "error") throw new MailflareError(`Mailflare: ${result.description ?? result.type ?? "request failed"}`);
		// A submission adds a second, implicit Email/set response under the same id; the first is the answer.
		results[id] ??= result;
	}
	return results;
}

function toEmail(raw: JmapEmail): Email {
	const value = (parts: Array<{ partId: string; type: string }> | undefined, type: string) =>
		(parts ?? []).filter((part) => part.type === type).map((part) => raw.bodyValues?.[part.partId]?.value ?? "").join("");
	return {
		id: raw.id,
		mailboxId: ownerOf(Object.keys(raw.mailboxIds ?? {})[0] ?? ""),
		from: raw.from?.[0] ?? null,
		to: raw.to ?? [],
		cc: raw.cc ?? [],
		replyTo: raw.replyTo ?? [],
		subject: raw.subject ?? "",
		date: raw.receivedAt ?? "",
		messageId: raw.messageId?.[0] ?? null,
		references: raw.references ?? [],
		html: value(raw.htmlBody, "text/html"),
		text: value(raw.textBody, "text/plain"),
		attachmentCount: (raw.attachments ?? []).filter((part: { disposition?: string }) => part.disposition !== "inline").length,
	};
}

const EMAIL_PROPERTIES = [
	"mailboxIds", "from", "to", "cc", "replyTo", "subject", "receivedAt", "messageId", "references",
	"htmlBody", "textBody", "bodyValues", "attachments",
];

function emailCall(emailId: string): Call {
	return ["Email/get", { ids: [emailId], properties: EMAIL_PROPERTIES, fetchAllBodyValues: true }, "email"];
}

function toIdentities(result: Record<string, any>): Identity[] {
	return (result.list as Array<{ id: string; email: string }>).map(({ id, email }) => ({ id, email, mailboxId: ownerOf(id) }));
}

/** Null when the email is gone, or sits in a mailbox the app password cannot read. */
export async function getEmail(env: Env, emailId: string): Promise<Email | null> {
	const { email } = await jmap(env, [emailCall(emailId)]);
	return email.list[0] ? toEmail(email.list[0]) : null;
}

/** An email with every address the account may send from. */
export async function getEmailAndIdentities(env: Env, emailId: string): Promise<{ email: Email | null; identities: Identity[] }> {
	const { email, identities } = await jmap(env, [emailCall(emailId), ["Identity/get", { ids: null }, "identities"]]);
	return { email: email.list[0] ? toEmail(email.list[0]) : null, identities: toIdentities(identities) };
}

export async function listIdentities(env: Env): Promise<Identity[]> {
	const { identities } = await jmap(env, [["Identity/get", { ids: null }, "identities"]]);
	return toIdentities(identities);
}

/**
 * The address to answer from: the one the mail was sent to when Mailflare may
 * send as it, else one on the same domain (mail caught by a catch-all), else
 * the mailbox's own.
 */
export function pickReplyIdentity(identities: Identity[], mailboxId: string, recipients: string[]): Identity | null {
	const own = identities.filter((identity) => identity.mailboxId === mailboxId);
	const wanted = recipients.map((address) => address.toLowerCase());
	const domains = wanted.map((address) => address.split("@")[1]);
	return (
		wanted.map((address) => own.find((identity) => identity.email.toLowerCase() === address)).find(Boolean) ??
		domains.map((domain) => own.find((identity) => identity.email.toLowerCase().split("@")[1] === domain)).find(Boolean) ??
		own[0] ??
		null
	);
}

async function updateEmails(env: Env, update: Record<string, Record<string, unknown>>): Promise<void> {
	const { set } = await jmap(env, [["Email/set", { update }, "set"]]);
	const failed = Object.values(set.notUpdated ?? {}) as Array<{ type: string; description?: string }>;
	if (failed.length) {
		throw new MailflareError(failed[0].type === "notFound" ? "Email not found" : `Mailflare: ${failed[0].description ?? failed[0].type}`);
	}
}

export async function markRead(env: Env, emailId: string): Promise<void> {
	await updateEmails(env, { [emailId]: { "keywords/$seen": true } });
}

export async function star(env: Env, emailId: string): Promise<void> {
	await updateEmails(env, { [emailId]: { "keywords/$flagged": true } });
}

function moveTo(mailboxId: string, role: Role) {
	return { mailboxIds: { [`${mailboxId}~${role}`]: true } };
}

export async function archive(env: Env, mailboxId: string, emailId: string): Promise<void> {
	await updateEmails(env, { [emailId]: moveTo(mailboxId, "archive") });
}

export async function moveToSpam(env: Env, mailboxId: string, emailIds: string[]): Promise<void> {
	for (let i = 0; i < emailIds.length; i += SET_PAGE) {
		const page = emailIds.slice(i, i + SET_PAGE);
		await updateEmails(env, Object.fromEntries(page.map((id) => [id, { ...moveTo(mailboxId, "junk"), "keywords/$seen": true }])));
	}
}

/** Mailflare mailbox ids the app password can read. */
async function listMailboxIds(env: Env): Promise<string[]> {
	const { mailboxes } = await jmap(env, [["Mailbox/get", { ids: null, properties: ["id", "role"] }, "mailboxes"]]);
	return (mailboxes.list as Array<{ id: string }>).filter((item) => item.id.endsWith("~inbox")).map((item) => ownerOf(item.id));
}

/** Sender and recipients of inbox mail, newest first, a page per request. `limit` caps the emails read. */
async function scanInbox(
	env: Env,
	mailboxId: string,
	filter: Record<string, unknown>,
	limit: number,
): Promise<Array<{ id: string; from: string; to: string[] }>> {
	const found: Array<{ id: string; from: string; to: string[] }> = [];
	for (let position = 0; position < limit; position += GET_PAGE) {
		const { query, emails } = await jmap(env, [
			["Email/query", {
				filter: { ...filter, inMailbox: `${mailboxId}~inbox` },
				sort: [{ property: "receivedAt", isAscending: false }],
				position,
				limit: GET_PAGE,
			}, "query"],
			["Email/get", { "#ids": { resultOf: "query", name: "Email/query", path: "/ids" }, properties: ["from", "to"] }, "emails"],
		]);
		for (const item of emails.list as JmapEmail[]) {
			found.push({
				id: item.id,
				from: (item.from?.[0]?.email ?? "").toLowerCase(),
				to: ((item.to ?? []) as Address[]).map((address) => address.email.toLowerCase()),
			});
		}
		if (query.ids.length < GET_PAGE) break;
	}
	return found;
}

/** Move every inbox email from `sender` to Spam, in all mailboxes. Returns how many moved. */
export async function moveSenderToSpam(env: Env, sender: string): Promise<number> {
	let moved = 0;
	for (const mailboxId of await listMailboxIds(env)) {
		// The `from` filter is a substring match, so the exact address is checked here.
		const ids = (await scanInbox(env, mailboxId, { from: sender }, MAX_SCAN)).filter((item) => item.from === sender).map((item) => item.id);
		await moveToSpam(env, mailboxId, ids);
		moved += ids.length;
	}
	return moved;
}

export interface SenderStats {
	total: number;
	recipients: number;
}

/** Inbox emails per sender since `since`. `capped` says the scan stopped before reading them all. */
export async function countSenders(env: Env, since: Date): Promise<{ senders: Map<string, SenderStats>; capped: boolean }> {
	const seen = new Map<string, { total: number; to: Set<string> }>();
	let budget = MAX_SCAN;
	for (const mailboxId of await listMailboxIds(env)) {
		if (budget <= 0) break;
		const rows = await scanInbox(env, mailboxId, { after: since.toISOString() }, budget);
		budget -= rows.length;
		for (const row of rows) {
			if (!row.from) continue;
			const entry = seen.get(row.from) ?? { total: 0, to: new Set<string>() };
			entry.total += 1;
			for (const address of row.to) entry.to.add(address);
			seen.set(row.from, entry);
		}
	}
	return {
		senders: new Map([...seen].map(([sender, { total, to }]) => [sender, { total, recipients: to.size }])),
		capped: budget <= 0,
	};
}

/**
 * Send an email. Mailflare sends drafts, so this creates one and submits it
 * in the same request; Mailflare files the copy in Sent and threads it.
 */
export async function sendEmail(env: Env, email: OutgoingEmail): Promise<void> {
	const { identity } = email;
	const { draft, send } = await jmap(env, [
		["Email/set", {
			create: {
				draft: {
					mailboxIds: { [`${identity.mailboxId}~drafts`]: true },
					from: [{ name: null, email: identity.email }],
					to: email.to.map((address) => ({ name: null, email: address })),
					subject: email.subject,
					...(email.inReplyTo ? { inReplyTo: [email.inReplyTo] } : {}),
					...(email.references?.length ? { references: email.references } : {}),
					bodyValues: { text: { value: email.text }, html: { value: email.html } },
					textBody: [{ partId: "text", type: "text/plain" }],
					htmlBody: [{ partId: "html", type: "text/html" }],
				},
			},
		}, "draft"],
		["EmailSubmission/set", { create: { send: { emailId: "#draft", identityId: identity.id } } }, "send"],
	]);

	const draftError = draft.notCreated?.draft;
	if (draftError) throw new MailflareError(draftError.description ?? draftError.type);
	const sendError = send.notCreated?.send;
	if (!sendError) return;

	// Not sent, so the draft is still there. The bot keeps its own copy to retry from.
	const draftId = draft.created?.draft?.id;
	if (draftId) await jmap(env, [["Email/set", { destroy: [draftId] }, "destroy"]]).catch(() => {});
	throw new MailflareError(sendError.description ?? sendError.type);
}
