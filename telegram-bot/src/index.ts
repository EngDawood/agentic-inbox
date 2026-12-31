import { handleMailflareWebhook } from "./notify.ts";
import { handleTelegramWebhook } from "./bot.ts";
import type { Env } from "./types.ts";

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "POST" && pathname === "/mailflare/webhook") return handleMailflareWebhook(request, env);
		if (request.method === "POST" && pathname === "/telegram/webhook") return handleTelegramWebhook(request, env);
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
