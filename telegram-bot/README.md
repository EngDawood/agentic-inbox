# Mailflare Telegram bot

Read, answer and send your [Mailflare](https://github.com/coworkinc/mailflare) mail from Telegram. It is a small Worker of its own that talks to Mailflare through its public API (JMAP and webhooks), so Mailflare needs no change and its updates do not touch the bot. One bot covers every domain in Mailflare.

- **New mail** arrives as a card with buttons: mark read, star, full body, AI summary, forward, archive, block sender, open.
- **Reply** to a card in Telegram to answer by email, in the same thread.
- **Commands:** `/send`, `/senders [days]`, `/block`, `/unblock`, `/blocked`, `/cancel`, `/id`, `/help`.

## Set up

1. Create the storage and deploy. `MAILFLARE_URL` in `wrangler.jsonc` is your Mailflare address.

   ```bash
   pnpm install
   pnpm exec wrangler r2 bucket create mailflare-telegram-bot
   pnpm run deploy
   ```

2. In Mailflare, open **Settings → App passwords** and create one with JMAP access. Pick every mailbox the bot should handle.
3. In Mailflare, add a webhook for the **message.inbound** event with the address `https://<the bot's address>/mailflare/webhook`. Copy the signing secret, which is shown once.
4. Add the secrets to the Worker, in the Cloudflare dashboard (**Settings → Variables and Secrets**) or with `wrangler secret put <NAME>`:

   | Secret | Value |
   | --- | --- |
   | `MAILFLARE_APP_PASSWORD` | From step 2 |
   | `MAILFLARE_WEBHOOK_SECRET` | From step 3 |
   | `TELEGRAM_BOT_TOKEN` | From [@BotFather](https://t.me/BotFather) |
   | `TELEGRAM_CHAT_ID` | Your chat ID. Separate several with commas: the first gets the cards, all can use the bot |
   | `TELEGRAM_WEBHOOK_SECRET` | Any long random text of letters, digits, `_` and `-` |

5. In Mailflare, press **Send test** on the webhook. The bot connects itself to Telegram and says so in your chat.

> A Telegram bot has one webhook. If the token is already used by another app, step 5 moves the bot here and that app stops getting button taps and replies.

## Good to know

- **Replies go out from the address the mail was sent to**, if Mailflare can send from it. For mail caught by a catch-all, the bot uses your address on the same domain, and the card says which. To reply from the exact address, add it as an alias in Mailflare.
- **Forwarding leaves attachments out.** The preview warns you when there are any.
- **The blocklist belongs to the bot.** New mail from a blocked sender goes to Spam without an alert.
- Mail that Mailflare files as spam sends no alert.
- The bot stores no mail, only which card is which email, drafts and the blocklist, in its R2 bucket.

## Security

Mailflare deliveries need a valid HMAC signature. Telegram updates need the secret header and a chat on the list. With a secret missing, the bot refuses everything.

## Tests

```bash
pnpm test
pnpm run typecheck
```
