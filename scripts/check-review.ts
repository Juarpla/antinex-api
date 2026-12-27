// Manual integration check. Never use a customer case or print raw responses.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { opinion } from "../contracts/opinion.ts";
import cases from "../contracts/review.json" with { type: "json" };

const endpoint = "https://antinex-api.juarpla.workers.dev/v1/case-review";
try {
  const file = new URL("../.env.review", import.meta.url);
  const token = parseEnv(readFileSync(file, "utf8")).ANTINEX_REVIEW_TOKEN;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error();
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(cases.http),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
  });
  console.log("HTTP", response.status);
  if (response.status !== 200) throw new Error();
  const result = opinion(await response.json(), cases.http);
  if (!result) throw new Error();
  console.log(result.assessment, result.action);
} catch {
  console.error("No se pudo verificar la segunda opinión con .env.review.");
  process.exitCode = 1;
}
