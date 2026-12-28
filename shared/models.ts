// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/** Workers AI models offered for the email agent. All support tool calling. */
export const AGENT_MODELS = [
	{ id: "@cf/zai-org/glm-4.7-flash", label: "GLM 4.7 Flash (Default)" },
	{ id: "@cf/google/gemma-4-26b-a4b-it", label: "Google Gemma 4 26B" },
	{ id: "@cf/meta/llama-4-scout-17b-16e-instruct", label: "Meta Llama 4 Scout 17B" },
] as const;

export const DEFAULT_AGENT_MODEL: string = AGENT_MODELS[0].id;

/** Previously offered models that Workers AI no longer serves. Mailboxes may still have them saved. */
const RETIRED_AGENT_MODELS = new Set([
	"@cf/meta/llama-3-8b-instruct",
	"@cf/qwen/qwen1.5-14b-chat",
	"@cf/google/gemma-7b-it",
]);

/** The model to run for a saved setting: the default when it is unset or retired. */
export function resolveAgentModel(saved: unknown): string {
	const model = typeof saved === "string" ? saved.trim() : "";
	return !model || RETIRED_AGENT_MODELS.has(model) ? DEFAULT_AGENT_MODEL : model;
}
