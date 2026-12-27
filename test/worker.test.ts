import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import worker, { AgnesBudget } from "../src/worker.ts";
import cases from "../contracts/review.json" with { type: "json" };

type Env = Parameters<typeof worker.fetch>[1];
const token = randomBytes(32).toString("hex");
const digest = createHash("sha256").update(token).digest("hex");
function submit(env: Env, body = JSON.stringify(cases.http), bearer = token) {
  return worker.fetch(
    new Request("https://example.invalid/v1/case-review", {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "192.0.2.15",
        Cookie: "private-marker",
        ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
      },
    }),
    env,
  );
}
test("Worker rejects extras, oversized payloads and missing key before any external call", async () => {
  const env = {} as Env;
  assert.equal((await submit(env)).status, 503);
  assert.equal(
    (
      await submit(
        env,
        JSON.stringify({ ...cases.http, phone: "private-marker" }),
      )
    ).status,
    400,
  );
  assert.equal((await submit(env, "x".repeat(257))).status, 413);
  assert.equal(
    (
      await submit(
        env,
        '{"category":"voice","category":"link","signal":"unencrypted","quality":"structure"}',
      )
    ).status,
    400,
  );
});
test("private beta fails closed and rejects unauthorized requests before counting or calling Agnes", async () => {
  const env = { AGNES_API_KEY: "qa" } as Env;
  assert.equal((await submit(env)).status, 503);
  env.REVIEW_TOKEN_SHA256 = digest;
  assert.equal((await submit(env, undefined, "")).status, 401);
  assert.equal((await submit(env, undefined, "0".repeat(64))).status, 401);
  delete env.AGNES_API_KEY;
  assert.equal((await submit(env)).status, 503);
});

test("Worker sends only canonical data to the global quota and enforces per-client limits", async () => {
  let count = 0;
  const env: Env = {
    AGNES_API_KEY: "qa",
    REVIEW_TOKEN_SHA256: digest,
    AGNES_DAILY_LIMIT: "2",
    FREE_TOKENS_PER_DAY: "1600",
    FREE_REVIEWS_PER_DAY: "3",
    INSTALLATIONS: {} as Env["INSTALLATIONS"],
    PER_CLIENT: {
      async limit() {
        return { success: ++count === 1 };
      },
    },
    BUDGET: {
      getByName() {
        return {
          async fetch(_url, init) {
            assert.deepEqual(init, {
              method: "POST",
              body: JSON.stringify(cases.http),
            });
            return Response.json({});
          },
        };
      },
    },
  };
  assert.equal((await submit(env)).status, 200);
  assert.equal((await submit(env)).status, 429);
});
test("durable quota reserves failures too, across instances, without storing cases", async (t) => {
  let saved: unknown;
  const transaction: ConstructorParameters<
    typeof AgnesBudget
  >[0]["storage"]["transaction"] = async (fn) =>
    fn({
      async get() {
        return saved as undefined;
      },
      async put(_key, value) {
        saved = value;
      },
    });
  const env = { AGNES_API_KEY: "qa", AGNES_DAILY_LIMIT: "2" } as Env;
  const run = () =>
    new AgnesBudget({ storage: { transaction } }, env).fetch(
      new Request("https://review.internal/", {
        method: "POST",
        body: JSON.stringify(cases.http),
      }),
    );
  const provider = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      assert.equal(init.redirect, "manual");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("CF-Connecting-IP"), "0.0.0.0");
      assert.equal(headers.get("Authorization"), "Bearer qa");
      if (!saved || Object.values(saved).length === 0)
        throw Error("quota not reserved");
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: '{"assessment":"caution","action":"sender"}',
            },
          },
        ],
      });
    },
  );
  assert.deepEqual(await (await run()).json(), {
    assessment: "caution",
    action: "sender",
  });
  provider.mock.mockImplementationOnce(async () =>
    Response.redirect("https://example.invalid/blocked", 307),
  );
  assert.equal((await run()).status, 502);
  assert.equal((await run()).status, 429);
  assert.equal(provider.mock.callCount(), 2);
  assert.deepEqual(Object.keys(saved as object).sort(), [
    "count",
    "day",
    "minute",
    "total",
  ]);
});
