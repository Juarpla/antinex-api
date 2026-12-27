import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { agnes, endpoint, model } from "../src/case-review/agnes.ts";
import {
  parseAnswer,
  prompt,
  summaryFrom,
} from "../src/case-review/contract.ts";
import { service } from "../src/case-review/service.ts";
import cases from "../contracts/review.json" with { type: "json" };
import { optionsFor } from "../contracts/opinion.ts";

const answer = { assessment: "caution", action: "sender" } as const;
const input = JSON.stringify(cases.http);
const privateData = {
  name: "QA-Person",
  tel: "+12025550114",
  url: "https://example.invalid/h7-marker",
  text: "QA-Message",
  audio: "QA-Recording",
  vault: "QA-Vault",
};
const key = "qa-secret-sentinel";
function output(content = JSON.stringify(answer)) {
  return Response.json({
    choices: [
      { finish_reason: "stop", message: { role: "assistant", content } },
    ],
  });
}
async function setup(t: TestContext, ...args: Parameters<typeof service>) {
  const server = service(...args);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/v1/case-review";
  return (body: BodyInit = input, headers = {}, suffix = "") =>
    fetch(url + suffix, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
      duplex: "half",
    } as RequestInit);
}

test("all local reasons have a closed set of responses", () => {
  for (const record of Object.values(cases)) {
    assert.deepEqual(summaryFrom({ ...record }), record);
    const allowed = optionsFor(record);
    for (const assessment of allowed.assessments)
      for (const action of allowed.actions) {
        const valid = { assessment, action };
        assert.deepEqual(parseAnswer(JSON.stringify(valid), record), valid);
      }
    for (const assessment of ["safe", "fraud", "authentic"])
      assert.throws(() =>
        parseAnswer(JSON.stringify({ ...answer, assessment }), record),
      );
  }
  assert.throws(() => parseAnswer(JSON.stringify(answer), cases.audioQuiet));
  assert.throws(() => parseAnswer(JSON.stringify(answer), cases.textLow));
  assert.throws(() => agnes(" "));
});

test("real HTTP boundary strips headers, rejects private data, forwards only catalog values and never logs", async (t) => {
  const logs = ["log", "warn", "error", "info", "debug"] as const;
  const spies = logs.map((k) => t.mock.method(console, k, () => {}));
  let calls = 0;
  const send = await setup(
    t,
    agnes(key, async (url, opts) => {
      calls++;
      assert.equal(url, endpoint);
      assert.equal(opts?.redirect, "error");
      assert.equal(opts?.method, "POST");
      assert.deepEqual(opts?.headers, {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      });
      const body = String(opts?.body);
      for (const marker of [...Object.values(privateData), key])
        assert.ok(!body.includes(marker));
      assert.deepEqual(JSON.parse(body), {
        model,
        stream: false,
        max_tokens: 128,
        temperature: 0,
        messages: [{ role: "user", content: prompt(cases.http) }],
      });
      return output();
    }),
  );
  for (const [field, value] of Object.entries(privateData)) {
    for (const payload of [
      { ...cases.http, [field]: value },
      { ...cases.http, signal: value },
    ]) {
      const res = await send(JSON.stringify(payload));
      assert.equal(res.status, 400);
      assert.equal(await res.text(), "{}");
    }
  }
  for (const body of [
    "null",
    "{}",
    "{",
    JSON.stringify([cases.http]),
    input.replace("link", "voice"),
    input.replace("{", '{"category":"link",'),
    input.replace("link", "l\\u0069nk"),
  ]) {
    assert.equal((await send(body)).status, 400);
  }
  assert.equal((await send(input, {}, "?id=qa")).status, 404);
  assert.equal(
    (await send(input, { "Content-Type": "text/plain" })).status,
    415,
  );
  assert.equal((await send("x".repeat(257))).status, 413);
  assert.equal((await send(new Blob(["y".repeat(257)]).stream())).status, 413);
  assert.equal(calls, 0);
  const res = await send(input, {
    "X-Forwarded-For": privateData.tel,
    Authorization: privateData.name,
    Cookie: "vault=" + privateData.vault,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), answer);
  assert.equal(calls, 1);
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
});

test("malformed or untrusted provider output is never reflected or retried", async (t) => {
  const bad = [
    () => new Response(privateData.name, { status: 503 }),
    () => new Response("data: " + input),
    () => output("x".repeat(17000)),
    () => output(privateData.url),
    () => output('{"action":"call","action":"sender","assessment":"caution"}'),
    () => output(JSON.stringify({ ...answer, text: privateData.text })),
    () => output(JSON.stringify({ ...answer, action: "call" })),
    () =>
      Response.json({
        choices: [
          {
            finish_reason: "length",
            message: { content: JSON.stringify(answer), role: "assistant" },
          },
        ],
      }),
    () => {
      throw Error(privateData.vault);
    },
  ];
  let calls = 0;
  const send = await setup(
    t,
    agnes(key, async () => bad[calls++]()),
    { perMinute: 20 },
  );
  for (let i = 0; i < bad.length; i++) {
    const res = await send();
    assert.equal(res.status, 502);
    assert.equal(await res.text(), "{}");
    assert.equal(calls, i + 1);
  }
});

test("deadline aborts transport, releases slot and enforces limits independent of forwarded headers", async (t) => {
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const send = await setup(
    t,
    agnes(key, async (_, opts) => {
      if (++calls === 1) {
        started.resolve();
        await delay(10000, undefined, { signal: opts?.signal ?? undefined });
      }
      return output();
    }),
    { timeoutMs: 150, concurrent: 1, perMinute: 2 },
  );
  const pending = send();
  await started.promise;
  assert.equal((await send()).status, 429);
  assert.equal((await pending).status, 504);
  assert.equal((await send()).status, 200);
  assert.equal(
    (await send(input, { "X-Forwarded-For": "192.0.2.10" })).status,
    429,
  );
  assert.equal(calls, 2);
});
