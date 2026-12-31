/** Outgoing email bodies: plain text to HTML, quoted replies, forwarded messages. */

import { decodeHtmlEntities } from "./telegram-html.ts";
import type { Email } from "./mailflare.ts";

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function lineBreaks(text: string): string {
	return escapeHtml(text).replace(/\n/g, "<br>");
}

export function textToHtml(text: string): string {
	return `<div>${lineBreaks(text)}</div>`;
}

/** The email as HTML. A text-only email is escaped, so its line breaks and any "<" survive. */
export function htmlBody(email: Email): string {
	return email.html || textToHtml(email.text);
}

/** The email as plain text: its own text part when it has one, else its HTML without the markup. */
export function plainBody(email: Email): string {
	if (email.text.trim()) return email.text.trim();
	return decodeHtmlEntities(
		email.html
			.replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/\s+/g, " ")
			.replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
			.replace(/<[^>]+>/g, " "),
	)
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Like "Thu, Dec 31, 2026, 1:17 PM UTC". */
function formatDate(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return `${date.toLocaleString("en-US", {
		weekday: "short", month: "short", day: "numeric", year: "numeric",
		hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC",
	})} UTC`;
}

export function buildReply(reply: string, original: Email): { html: string; text: string } {
	const quoted = plainBody(original);
	if (!quoted) return { html: textToHtml(reply), text: reply };
	const heading = `On ${formatDate(original.date)}, ${original.from?.email ?? "unknown"} wrote:`;
	return {
		// The marker class makes Mailflare fold the quote, as it does for its own replies.
		html: `${textToHtml(reply)}<br><div class="mailflare-quote" data-mailflare-quote="1"><blockquote style="border-left: 2px solid #ccc; margin: 0; padding-left: 1em; color: #666;">${escapeHtml(heading)}<br><br>${lineBreaks(quoted)}</blockquote></div>`,
		text: `${reply}\n\n${heading}\n${quoted.split("\n").map((line) => `> ${line}`).join("\n")}`,
	};
}

export function buildForward(original: Email): { html: string; text: string } {
	const text = [
		"---------- Forwarded message ----------",
		`From: ${original.from?.email ?? ""}`,
		`Date: ${formatDate(original.date)}`,
		`Subject: ${original.subject}`,
		"",
		plainBody(original),
	].join("\n");
	return { html: textToHtml(text), text };
}
