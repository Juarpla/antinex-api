import { readBody } from "./body.ts";
import { prompt, parseAnswer } from "./contract.ts";
import type { Summary } from "../../contracts/opinion.ts";

export const model = "agnes-3.0-flash";
export const endpoint = "https://apihub.agnes-ai.com/v1/chat/completions";

export function agnes(apiKey: string, transport: typeof fetch = fetch) {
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
      throw new Error("provider");
    }
    const result = JSON.parse(await readBody(response.body, 16384));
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
