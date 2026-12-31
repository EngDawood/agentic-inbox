export interface Env {
	/** Bot state only: which chat message is which email, drafts, the blocklist. No mail is stored here. */
	BUCKET: R2Bucket;
	AI: Ai;
	/** Where Mailflare runs, e.g. `https://mail.example.com`. */
	MAILFLARE_URL: string;
	/** A Mailflare app password with JMAP access. Secret. */
	MAILFLARE_APP_PASSWORD: string;
	/** Signing secret of the Mailflare webhook that calls `/mailflare/webhook`. Secret. */
	MAILFLARE_WEBHOOK_SECRET: string;
	/** From @BotFather. Secret. */
	TELEGRAM_BOT_TOKEN: string;
	/** Comma-separated chat ids. The first receives notifications; all may use the bot. */
	TELEGRAM_CHAT_ID: string;
	/** Echoed by Telegram on every webhook delivery. Secret. */
	TELEGRAM_WEBHOOK_SECRET: string;
}
