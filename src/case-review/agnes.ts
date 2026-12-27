import { readBody } from "./body.ts";
import { prompt, parseAnswer } from "./contract.ts";
import type { Summary } from "../../contracts/opinion.ts";

export const model = "agnes-3.0-flash";
export const endpoint = "https://apihub.agnes-ai.com/v1/chat/completions";

export class ProviderLimited extends Error {
  readonly retryAt: number;
  constructor(retry: string | null) {
    super("limited");
    const now = Date.now();
    const target =
      retry && /^\d+$/.test(retry)
        ? now + Number(retry) * 1000
        : Date.parse(retry ?? "");
    this.retryAt = Math.min(now + 86400000, Math.max(now + 60000, target || 0));
  }
}

export function agnes(
  apiKey: string,
  transport: typeof fetch = fetch,
  record?: (tokens: number) => void,
) {
  if (!apiKey.trim()) throw new Error("AGNES_API_KEY required");
  return async (summary: Summary, signal: AbortSignal) => {
    const response = await transport(endpoint, {
      method: "POST",
      signal,
      redirect: "error",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey,
      },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: 128,
        temperature: 0,
        messages: [{ role: "user", content: prompt(summary) }],
      }),
    });
    if (
      response.status !== 200 ||
      !response.body ||
      !/^application\/json(?:;|$)/i.test(
        response.headers.get("content-type") ?? "",
      )
    ) {
      await response.body?.cancel();
      if (response.status === 429)
        throw new ProviderLimited(response.headers.get("retry-after"));
      throw new Error("provider");
    }
    const result = JSON.parse(await readBody(response.body, 16384));
    const total = usageTokens(result?.usage);
    if (total) record?.(total);
    const choice = result?.choices?.[0];
    if (
      !Array.isArray(result?.choices) ||
      result.choices.length !== 1 ||
      choice?.finish_reason !== "stop" ||
      choice.message?.role !== "assistant" ||
      choice.message.tool_calls ||
      choice.message.function_call ||
      choice.message.refusal
    ) {
      throw new Error("invalid");
    }
    return parseAnswer(choice.message.content, summary);
  };
}

export function usageTokens(usage?: {
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
}) {
  if (!usage) return;
  const {
    total_tokens: total,
    prompt_tokens: input,
    completion_tokens: output,
  } = usage;
  const valid = (x?: number): x is number =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x < 1000000;
  const sum = valid(input) && valid(output) ? input + output : 0;
  return Math.max(valid(total) ? total : 0, sum) || undefined;
}
