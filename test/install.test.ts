import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  createHash,
  randomBytes,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { encode } from "cbor2";
import worker, { AgnesBudget, InstallReview } from "../src/worker.ts";
import { authenticate, checkPlay, clientData } from "../src/attestation.ts";
import { usageTokens } from "../src/case-review/agnes.ts";
import { prompt } from "../src/case-review/contract.ts";
import { reserveTokens } from "../src/install.ts";
import cases from "../contracts/review.json" with { type: "json" };
const id = () => randomBytes(32).toString("base64url");
const cert = id();
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest();
const raw = JSON.stringify(cases.http);
function verdict(requestHash: string) {
  return {
    requestDetails: {
      requestPackageName: "com.antinex",
      timestampMillis: String(Date.now()),
      requestHash,
    },
    appIntegrity: {
      packageName: "com.antinex",
      appRecognitionVerdict: "PLAY_RECOGNIZED",
      certificateSha256Digest: [cert],
    },
    deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
    accountDetails: { appLicensingVerdict: "LICENSED" },
  };
}
test("Play verification binds request, package, signer, time, device and license", () => {
  const data = verdict("match"),
    now = Date.now();
  assert.equal(checkPlay(data, "match", cert, now), true);
  assert.equal(checkPlay(data, "other", cert, now), false);
  assert.equal(checkPlay(data, "match", id(), now), false);
  assert.equal(checkPlay(data, "match", cert, now + 121000), false);
  for (const changed of [
    { accountDetails: {} },
    { requestDetails: {} },
    { deviceIntegrity: {} },
    { testingDetails: { isTestingResponse: true } },
    { appIntegrity: { ...data.appIntegrity, packageName: "other" } },
  ]) {
    assert.ok(!checkPlay({ ...data, ...changed }, "match", cert, now));
  }
});
test("App Attest assertions bind the app, exact bytes and increasing counter", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const registration = {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    signCount: 0,
  };
  const env = { APPLE_TEAM_ID: "EXAMPLE123" };
  const who = { platform: "ios" as const, id: id() };
  const payload = clientData(who, id(), raw);
  const authenticatorData = Buffer.concat([
    hash("EXAMPLE123.com.antinex"),
    Buffer.from([0, 0, 0, 0, 1]),
  ]);
  const signature = sign(
    "sha256",
    hash(Buffer.concat([authenticatorData, hash(payload)])),
    privateKey,
  );
  const proof = Buffer.from(
    encode({
      signature: new Uint8Array(signature),
      authenticatorData: new Uint8Array(authenticatorData),
    }),
  ).toString("base64");
  assert.deepEqual(await authenticate(env, who, proof, payload, registration), {
    ...registration,
    signCount: 1,
  });
  assert.equal(
    await authenticate(env, who, proof, payload + " ", registration),
    false,
  );
  assert.equal(
    await authenticate(env, who, proof, payload, {
      ...registration,
      signCount: 1,
    }),
    false,
  );
  assert.equal(await authenticate(env, who, proof, payload), false);
  assert.equal(
    await authenticate({}, who, proof, payload, registration),
    false,
  );
});
test("fixed summaries fit the preauthorization, usage parser ignores missing or invalid counts", () => {
  for (const c of Object.values(cases))
    assert.ok(Buffer.byteLength(prompt(c)) + 128 + 64 <= reserveTokens);
  assert.equal(usageTokens({ total_tokens: 45 }), 45);
  assert.equal(
    usageTokens({ total_tokens: 4, prompt_tokens: 100, completion_tokens: 12 }),
    112,
  );
  assert.equal(usageTokens({ total_tokens: -5 }), undefined);
  assert.equal(usageTokens(), undefined);
});
function harness(t: TestContext) {
  const stores = new Map<string, Map<string, any>>();
  const storage = (name: string) => {
    const data = new Map<string, any>();
    stores.set(name, data);
    const store: any = {
      async get(k: string) {
        return structuredClone(data.get(k));
      },
      async put(k: string, v: unknown) {
        data.set(k, structuredClone(v));
      },
      async setAlarm() {},
      async deleteAll() {
        data.clear();
      },
      async transaction(fn: Function) {
        return fn(store);
      },
    };
    return store;
  };
  const installations = new Map<string, InstallReview>();
  const key = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  }).privateKey.export({ type: "pkcs8", format: "pem" });
  const env: Parameters<typeof worker.fetch>[1] = {
    PLAY_CERT_SHA256: cert,
    PLAY_SERVICE_ACCOUNT: JSON.stringify({
      private_key: key,
      client_email: id() + "@test.iam.gserviceaccount.com",
    }),
    AGNES_API_KEY: "fake",
    FREE_REVIEWS_PER_DAY: "3",
    FREE_TOKENS_PER_DAY: "1600",
    AGNES_DAILY_LIMIT: "100",
    PER_CLIENT: {
      async limit() {
        return { success: true };
      },
    },
    INSTALLATIONS: {
      getByName(name) {
        if (!installations.has(name))
          installations.set(
            name,
            new InstallReview({ storage: storage(name) }, env),
          );
        const instance = installations.get(name)!;
        return { fetch: (u, opts) => instance.fetch(new Request(u, opts)) };
      },
    },
    BUDGET: {
      getByName() {
        return { fetch: (u, opts) => budget.fetch(new Request(u, opts)) };
      },
    },
  };
  const budget = new AgnesBudget({ storage: storage("global") }, env);
  const calls: string[] = [];
  const usage: (number | "limit" | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token")
      return Response.json({ access_token: "mock", expires_in: 3600 });
    if (url.endsWith(":decodeIntegrityToken"))
      return Response.json({
        tokenPayloadExternal: verdict(
          JSON.parse(String(init.body)).integrity_token,
        ),
      });
    assert.ok(url.startsWith("https://apihub.agnes-ai.com/"));
    calls.push(JSON.stringify(init));
    const total_tokens = usage.shift();
    if (total_tokens === "limit")
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "120" },
      });
    return Response.json({
      usage: { total_tokens },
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
  });
  const start = (key: string) =>
    worker.fetch(
      new Request("https://example.invalid/v1/review-challenge", {
        method: "POST",
        headers: headers(key),
      }),
      env,
    );
  const headers = (key: string) => ({
    "Content-Type": "application/json",
    "CF-Connecting-IP": "192.0.2.13",
    "X-Antinex-Installation": key,
    "X-Antinex-Platform": "android",
  });
  async function offer(key: string) {
    const r = await start(key);
    assert.equal(r.status, 200);
    const { nonce } = (await r.json()) as { nonce: string };
    const proof = hash(
      clientData({ id: key, platform: "android" }, nonce, raw),
    ).toString("base64url");
    return (body = raw) =>
      worker.fetch(
        new Request("https://example.invalid/v1/case-review", {
          method: "POST",
          headers: {
            ...headers(key),
            "X-Antinex-Proof": proof,
            "X-Antinex-Nonce": nonce,
          },
          body,
        }),
        env,
      );
  }
  return { offer, start, stores, usage, env, calls };
}
test("parallel submissions, replay and payload substitution never double spend", async (t) => {
  const h = harness(t),
    a = id();
  const first = await h.offer(a);
  assert.equal((await first(JSON.stringify(cases.none))).status, 401);
  assert.equal((await first()).status, 401);
  const next = await h.offer(a);
  h.usage.push(200);
  const results = await Promise.all([next(), next()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
  assert.equal((await next()).status, 401);
  assert.equal(h.calls.length, 1);
  for (const item of [a, "192.0.2.13", "X-Antinex", "integrity_token"])
    assert.ok(!h.calls[0].includes(item));
  for (const r of results) assert.equal(r.headers.has("X-Usage-Tokens"), false);
});
test("per-installation requests and token budget are independent of IP, reset at UTC midnight, global caps remain", async (t) => {
  const h = harness(t),
    a = id(),
    b = id(),
    c = id();
  const now = Date.UTC(2026, 1, 1, 12);
  const clock = t.mock.method(Date, "now", () => now);
  h.usage.push(200, 200, 200, 650, 300, 150);
  for (let i = 0; i < 3; i++)
    assert.equal((await (await h.offer(a))()).status, 200);
  const exhausted = await h.start(a);
  assert.equal(exhausted.status, 429);
  assert.equal(exhausted.headers.get("X-Antinex-Limit"), "daily");
  assert.equal((await (await h.offer(b))()).status, 200);
  assert.equal((await h.start(b)).status, 429);
  assert.equal((await (await h.offer(c))()).status, 200);
  assert.equal(h.calls.length, 5);
  const record = [...h.stores.values()]
    .map((s) => s.get("record"))
    .find((r) => r?.usage.attempts === 3);
  assert.equal(record.usage.spent, 600);
  assert.equal(record.usage.estimated, 0);
  assert.deepEqual(Object.keys(record), ["usage"]);
  h.env.AGNES_DAILY_LIMIT = "5";
  const capped = await (await h.offer(c))();
  assert.equal(capped.status, 429);
  assert.equal(capped.headers.get("X-Antinex-Limit"), "daily");
  const remaining = [...h.stores.values()]
    .map((s) => s.get("record"))
    .find((r) => r?.usage.spent === 300);
  assert.equal(remaining.usage.attempts, 1);
  assert.equal(h.calls.length, 5);
  clock.mock.mockImplementation(() => now + 86400000);
  assert.equal((await (await h.offer(a))()).status, 200);
});
test("no provider usage keeps the reservation, expiry and missing configuration fail closed", async (t) => {
  const h = harness(t),
    a = id();
  assert.equal((await (await h.offer(a))()).status, 200);
  assert.equal((await h.start(a)).status, 429);
  const old = await h.offer(id());
  const later = Date.now() + 125000;
  t.mock.method(Date, "now", () => later);
  assert.equal((await old()).status, 401);
  delete h.env.PLAY_CERT_SHA256;
  assert.equal((await h.start(id())).status, 503);
  assert.equal(h.calls.length, 1);
});

test("provider rate limits pause requests globally and release the installation reservation", async (t) => {
  const h = harness(t),
    a = id(),
    b = id();
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  h.usage.push("limit", 239);
  assert.equal((await (await h.offer(a))()).status, 429);
  clock.mock.mockImplementation(() => start + 65000);
  assert.equal((await (await h.offer(b))()).status, 429);
  assert.equal(h.calls.length, 1);
  for (const store of h.stores.values()) {
    if (store.has("record")) {
      assert.equal(store.get("record").usage.spent, 0);
      assert.equal(store.get("record").usage.attempts, 0);
    }
  }
  clock.mock.mockImplementation(() => start + 121000);
  assert.equal((await (await h.offer(a))()).status, 200);
  assert.equal(h.calls.length, 2);
});
