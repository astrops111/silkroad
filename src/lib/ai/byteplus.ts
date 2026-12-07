import OpenAI from "openai";
import { aiText, type AiTextOptions } from "./nvidia";

// ============================================================
// BytePlus ModelArk (ByteDance) — fallback for the it@ mail triage agent
// when NVIDIA fails (owner's choice: NVIDIA first, BytePlus second).
// OpenAI-compatible endpoint. Each model has its own free token quota
// (500k at sign-up), so BYTEPLUS_MODELS lists several, tried in order:
// when one fails (quota used up, busy, retired) the next is tried.
//
//   BYTEPLUS_API_KEY   ModelArk API key
//   BYTEPLUS_MODELS    comma list, e.g. "seed-2-0-lite-260228,seed-1-6-flash-250715"
//   BYTEPLUS_BASE_URL  optional, default Singapore region
// ============================================================

const DEFAULT_BASE_URL = "https://ark.ap-southeast.bytepluses.com/api/v3";

export function byteplusModels(): string[] {
  return (process.env.BYTEPLUS_MODELS ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
}

/**
 * Text completion for the mail agent: NVIDIA first (aiText, with its own
 * model fallbacks), then the BytePlus models (thinking off, so the free
 * quota isn't spent on hidden reasoning). Throws only when both fail.
 */
export async function emailAiText(opts: AiTextOptions): Promise<string> {
  let nvidiaError: unknown = null;
  try {
    const text = await aiText(opts);
    if (text.trim()) return text;
    console.warn("[ai/email] NVIDIA returned an empty answer — trying BytePlus");
  } catch (err) {
    nvidiaError = err;
    console.warn(
      "[ai/email] NVIDIA failed — trying BytePlus:",
      (err instanceof Error ? err.message : String(err)).slice(0, 200)
    );
  }

  const apiKey = process.env.BYTEPLUS_API_KEY;
  const models = byteplusModels();

  if (apiKey && models.length) {
    const client = new OpenAI({
      apiKey,
      baseURL: process.env.BYTEPLUS_BASE_URL || DEFAULT_BASE_URL,
      maxRetries: 1,
      timeout: 90_000,
    });
    for (const model of models) {
      try {
        const params = {
          model,
          messages: [
            ...(opts.system ? [{ role: "system" as const, content: opts.system }] : []),
            ...opts.messages,
          ],
          temperature: opts.temperature ?? 0.3,
          max_tokens: opts.maxTokens ?? 8000,
          stream: false as const,
          // ModelArk extension: Seed models think by default.
          thinking: { type: "disabled" },
        };
        const completion = await client.chat.completions.create(
          params as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming
        );
        const text = completion.choices[0]?.message?.content ?? "";
        if (text.trim()) return text;
        console.warn(`[byteplus] ${model} returned an empty answer — trying next model`);
      } catch (err) {
        const status = (err as { status?: number })?.status;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[byteplus] ${model} failed (${status ?? "no status"}): ${message.slice(0, 200)}`);
      }
    }
    console.warn("[byteplus] all models failed");
  }

  if (nvidiaError) throw nvidiaError;
  return "";
}
