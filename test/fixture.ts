// Local-only QA server. No key, external requests, request bodies or header logs.
import { service } from "../src/case-review/service.ts";
import { agnes } from "../src/case-review/agnes.ts";
import { optionsFor, type Summary } from "../contracts/opinion.ts";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const provider = agnes("fixture-only", async (_url, init) => {
  const mode = process.argv[2]
    ? readFileSync(process.argv[2], "utf8").trim()
    : "ok";
  await delay(mode === "timeout" ? 3000 : 400, undefined, {
    signal: init?.signal ?? undefined,
  });
  if (mode === "error") return new Response(null, { status: 503 });
  const prompt = JSON.parse(String(init?.body)).messages[0].content;
  const summary: Summary = JSON.parse(prompt.split("Observation: ")[1]);
  const options = optionsFor(summary);
  const content =
    mode === "invalid"
      ? "not a review"
      : JSON.stringify({
          assessment: options.assessments[0],
          action: "sender",
        });
  return Response.json({
    choices: [
      { finish_reason: "stop", message: { role: "assistant", content } },
    ],
  });
});
const app = service(provider, { timeoutMs: 1800, perMinute: 40 });
let attempts = 0;
app.on("request", (req, res) => {
  attempts++;
  const id = attempts;
  res.on("finish", () => console.log("request", id, "status", res.statusCode));
});
app.listen(18707, "127.0.0.1", () => console.log("ready"));
