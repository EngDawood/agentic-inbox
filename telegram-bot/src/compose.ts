/**
 * Writing email from Telegram: `/send` for a new email and the Forward
 * button on a notification.
 *
 * Both are short step-by-step chats. State lives in a per-chat draft
 * (see `TelegramDraft`), each text message fills in the current step, and
 * the email only goes out when the user taps Send on the preview.
 */

import { buildForward, plainBody, textToHtml } from "./content.ts";
import { getEmail, getEmailAndIdentities, listIdentities, pickReplyIdentity, sendEmail, MailflareError } from "./mailflare.ts";
import {
	sendMessage,
	editMessageText,
	answerCallbackQuery,
	escapeTelegramHtml,
	truncateText,
	getDraft,
	saveDraft,
	clearDraft,
	buildDraftCancelKeyboard,
	buildDraftPreviewKeyboard,
	TelegramAction,
	type InlineKeyboardButton,
	type TelegramConfig,
	type TelegramDraft,
	type TelegramMessageRef,
} from "./telegram.ts";
import type { Env } from "./types.ts";

const EMAIL_RE = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
/** Keeps the preview well under Telegram's 4096-character cap after escaping. */
const PREVIEW_BODY_LENGTH = 1500;
const MAX_FROM_BUTTONS = 20;

function parseRecipients(text: string): string[] | null {
	const list = text.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
	if (list.length === 0 || !list.every((a) => EMAIL_RE.test(a))) return null;
	return list;
}

// ── Starting a draft ───────────────────────────────────────────────

export async function startSendDraft(env: Env, config: TelegramConfig, chatId: number): Promise<void> {
	const identities = await listIdentities(env);
	if (identities.length === 0) {
		await sendMessage(config, { chatId, text: "⚠️ The app password has no mailbox it can send from. Create a new one in Mailflare." });
		return;
	}

	// One address means one obvious sender, so skip the question.
	if (identities.length === 1) {
		const [{ email, mailboxId }] = identities;
		await saveDraft(env.BUCKET, chatId, { kind: "send", step: "to", mailboxId, from: email });
		await sendMessage(config, {
			chatId,
			text: `✉️ <b>New email</b> from ${escapeTelegramHtml(email)}\n\nWho is it to? Send the address (comma-separate several).`,
			replyMarkup: buildDraftCancelKeyboard(),
		});
		return;
	}

	const fromOptions = identities.slice(0, MAX_FROM_BUTTONS).map((identity) => identity.email);
	await saveDraft(env.BUCKET, chatId, { kind: "send", step: "from", fromOptions });
	const buttons: InlineKeyboardButton[][] = fromOptions.map((email, i) => [
		{ text: email, callback_data: `${TelegramAction.DRAFT_FROM}${i}` },
	]);
	buttons.push(buildDraftCancelKeyboard().inline_keyboard[0]);
	await sendMessage(config, {
		chatId,
		text: "✉️ <b>New email</b>\n\nWhich address should it come from? Tap one, or type another of your Mailflare addresses.",
		replyMarkup: { inline_keyboard: buttons },
	});
}

export async function startForwardDraft(
	env: Env,
	config: TelegramConfig,
	chatId: number,
	ref: TelegramMessageRef,
	notificationMessageId: number,
): Promise<void> {
	const { email, identities } = await getEmailAndIdentities(env, ref.emailId);
	const identity = email && pickReplyIdentity(identities, email.mailboxId, [ref.recipient]);
	if (!email || !identity) {
		await sendMessage(config, { chatId, text: email ? "⚠️ This mailbox cannot send." : "⚠️ Email not found." });
		return;
	}
	const subject = email.subject;
	await saveDraft(env.BUCKET, chatId, {
		kind: "forward",
		step: "to",
		mailboxId: identity.mailboxId,
		from: identity.email,
		subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`,
		emailId: ref.emailId,
	});
	await sendMessage(config, {
		chatId,
		text: `↪️ <b>Forward</b> "${escapeTelegramHtml(truncateText(subject || "(no subject)", 120))}"\n\nWho should it go to? Send the address (comma-separate several).`,
		replyMarkup: buildDraftCancelKeyboard(),
		replyToMessageId: notificationMessageId,
	});
}

// ── Filling in steps ───────────────────────────────────────────────

/** Feed one text message into the chat's draft. */
export async function handleDraftInput(
	env: Env,
	config: TelegramConfig,
	chatId: number,
	draft: TelegramDraft,
	text: string,
): Promise<void> {
	switch (draft.step) {
		case "from": {
			const from = text.trim().toLowerCase();
			if (!EMAIL_RE.test(from)) {
				await sendMessage(config, { chatId, text: "That doesn't look like an email address. Try again, or tap one of the buttons." });
				return;
			}
			if (!(await setFromAndAskTo(env, config, chatId, draft, from))) {
				await sendMessage(config, { chatId, text: `⚠️ Mailflare can't send as ${escapeTelegramHtml(from)}. Add it as an alias there, or pick one of the addresses above.` });
			}
			return;
		}
		case "to": {
			const to = parseRecipients(text);
			if (!to) {
				await sendMessage(config, { chatId, text: "That doesn't look like a valid address. Try again." });
				return;
			}
			if (draft.kind === "forward") {
				const next = { ...draft, to: to.join(", "), step: "preview" as const };
				await saveDraft(env.BUCKET, chatId, next);
				await sendPreview(env, config, chatId, next);
				return;
			}
			await saveDraft(env.BUCKET, chatId, { ...draft, to: to.join(", "), step: "subject" });
			await sendMessage(config, { chatId, text: "Subject?", replyMarkup: buildDraftCancelKeyboard() });
			return;
		}
		case "subject": {
			await saveDraft(env.BUCKET, chatId, { ...draft, subject: text, step: "body" });
			await sendMessage(config, { chatId, text: "Now the message.", replyMarkup: buildDraftCancelKeyboard() });
			return;
		}
		case "body": {
			const next = { ...draft, body: text, step: "preview" as const };
			await saveDraft(env.BUCKET, chatId, next);
			await sendPreview(env, config, chatId, next);
			return;
		}
		case "preview":
			await sendMessage(config, { chatId, text: "⬆️ Tap Send or Cancel on the preview above." });
			return;
	}
}

/** Returns false, leaving the draft as it is, when Mailflare may not send as `from`. */
async function setFromAndAskTo(
	env: Env,
	config: TelegramConfig,
	chatId: number,
	draft: TelegramDraft,
	from: string,
): Promise<boolean> {
	const identity = (await listIdentities(env)).find((item) => item.email.toLowerCase() === from.toLowerCase());
	if (!identity) return false;
	await saveDraft(env.BUCKET, chatId, { ...draft, from: identity.email, mailboxId: identity.mailboxId, step: "to", fromOptions: undefined });
	await sendMessage(config, {
		chatId,
		text: `From ${escapeTelegramHtml(identity.email)}.\n\nWho is it to? Send the address (comma-separate several).`,
		replyMarkup: buildDraftCancelKeyboard(),
	});
	return true;
}

async function sendPreview(env: Env, config: TelegramConfig, chatId: number, draft: TelegramDraft): Promise<void> {
	let bodyText = draft.body ?? "";
	let attachments = 0;
	if (draft.kind === "forward") {
		const original = draft.emailId ? await getEmail(env, draft.emailId) : null;
		bodyText = original ? plainBody(original) : "(original email not found)";
		attachments = original?.attachmentCount ?? 0;
	}

	const title = draft.kind === "forward" ? "↪️ <b>Forward preview</b>" : "📤 <b>Preview</b>";
	const lines = [
		title,
		"",
		`<b>From:</b> ${escapeTelegramHtml(draft.from ?? "")}`,
		`<b>To:</b> ${escapeTelegramHtml(draft.to ?? "")}`,
		`<b>Subject:</b> ${escapeTelegramHtml(truncateText(draft.subject || "(no subject)", 200))}`,
		"",
		`<blockquote>${escapeTelegramHtml(truncateText(bodyText, PREVIEW_BODY_LENGTH)) || "(empty)"}</blockquote>`,
		...(attachments ? ["", `⚠️ ${attachments === 1 ? "The attachment is" : `The ${attachments} attachments are`} not forwarded. Forward from Mailflare to include files.`] : []),
	];
	await sendMessage(config, { chatId, text: lines.join("\n"), replyMarkup: buildDraftPreviewKeyboard() });
}

// ── Draft buttons ──────────────────────────────────────────────────

/**
 * Handle Send, Cancel, and From taps. Returns false for any other action so
 * the caller can treat it as a notification button.
 */
export async function handleDraftCallback(
	env: Env,
	config: TelegramConfig,
	queryId: string,
	data: string,
	chatId: number,
	messageId: number,
): Promise<boolean> {
	if (data === TelegramAction.DRAFT_CANCEL) {
		await clearDraft(env.BUCKET, chatId);
		await answerCallbackQuery(config, queryId, "Cancelled");
		await editMessageText(config, { chatId, messageId, text: "❌ <i>Draft cancelled.</i>" }).catch(() => {});
		return true;
	}

	if (data.startsWith(TelegramAction.DRAFT_FROM)) {
		const draft = await getDraft(env.BUCKET, chatId);
		const from = draft?.step === "from" ? draft.fromOptions?.[Number(data.slice(TelegramAction.DRAFT_FROM.length))] : undefined;
		if (!draft || !from) {
			await answerCallbackQuery(config, queryId, "This draft has expired. Start again with /send.");
			return true;
		}
		await answerCallbackQuery(config, queryId, from);
		if (!(await setFromAndAskTo(env, config, chatId, draft, from))) {
			await sendMessage(config, { chatId, text: `⚠️ Mailflare can't send as ${escapeTelegramHtml(from)} any more. Start again with /send.` });
		}
		return true;
	}

	if (data === TelegramAction.DRAFT_SEND) {
		const draft = await getDraft(env.BUCKET, chatId);
		if (!draft || draft.step !== "preview") {
			await answerCallbackQuery(config, queryId, "This draft has expired.");
			await editMessageText(config, { chatId, messageId, text: "⌛ <i>This draft has expired.</i>" }).catch(() => {});
			return true;
		}
		// Clear before sending so a double tap can't send twice.
		await clearDraft(env.BUCKET, chatId);
		await answerCallbackQuery(config, queryId, "Sending…");

		const result = await deliverDraft(env, draft);
		if (!result.ok) {
			// Put the draft back only when Mailflare said it was not sent. After
			// a lost connection a retry could send it twice.
			if (result.retry) await saveDraft(env.BUCKET, chatId, draft);
			await sendMessage(config, {
				chatId,
				text: `⚠️ ${escapeTelegramHtml(result.error)}${result.retry ? "\n\nTap Send again to retry." : ""}`,
			});
			return true;
		}
		const verb = draft.kind === "forward" ? "Forwarded" : "Sent";
		await editMessageText(config, {
			chatId,
			messageId,
			text: `✅ <b>${verb}</b> to ${escapeTelegramHtml(draft.to ?? "")}\n<b>Subject:</b> ${escapeTelegramHtml(truncateText(draft.subject || "(no subject)", 200))}`,
		});
		return true;
	}

	return false;
}

// ── Sending ────────────────────────────────────────────────────────

type DeliverResult = { ok: true } | { ok: false; error: string; retry: boolean };

async function deliverDraft(env: Env, draft: TelegramDraft): Promise<DeliverResult> {
	try {
		if (!draft.mailboxId || !draft.from || !draft.to) throw new MailflareError("Draft is incomplete");
		const identity = (await listIdentities(env)).find((item) => item.mailboxId === draft.mailboxId && item.email === draft.from);
		if (!identity) throw new MailflareError(`Mailflare can't send as ${draft.from}`);

		let content = { html: textToHtml(draft.body ?? ""), text: draft.body ?? "" };
		if (draft.kind === "forward") {
			const original = draft.emailId ? await getEmail(env, draft.emailId) : null;
			if (!original) throw new MailflareError("Original email not found");
			content = buildForward(original);
		}
		await sendEmail(env, { identity, to: draft.to.split(", "), subject: draft.subject ?? "", ...content });
		return { ok: true };
	} catch (e) {
		if (e instanceof MailflareError) return { ok: false, error: e.message, retry: true };
		console.error("Telegram send failed:", (e as Error).message);
		return { ok: false, error: "Lost contact with Mailflare. Check Sent there before you send it again.", retry: false };
	}
}
