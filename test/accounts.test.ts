import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPair, SignJWT, exportJWK, exportPKCS8 } from "jose";
import { accountRoute, type AccountEnv } from "../src/accounts.ts";
import { exchange, type Provider, origin } from "../src/login-provider.ts";
import worker from "../src/worker.ts";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(
    readFileSync(
      new URL("../migrations/0001_accounts.sql", import.meta.url),
      "utf8"
    )
  );
  const env: AccountEnv = {
    LOGIN_APPLE_PRIVATE_KEY: "fixture",
    LOGIN_APPLE_TEAM: "fixture",
    LOGIN_APPLE_KEY_ID: "fixture",
    LOGIN_GOOGLE_ID: "test-id",
    LOGIN_GOOGLE_SECRET: "test-secret",
    PER_CLIENT: { limit: async () => ({ success: true }) },
    ACCOUNTS: {
      prepare(q) {
        return {
          bind(...params) {
            const stmt = db.prepare(q);
            return {
              async first() {
                return stmt.get(...params) ?? null;
              },
              async run() {
                return stmt.run(...params);
              },
            };
          },
        };
      },
      async batch(queries) {
        return Promise.all(queries.map((s) => s.run()));
      },
    } as AccountEnv["ACCOUNTS"],
  };
  let subject = "subject-1",
    revocations = 0;
  const verify: typeof exchange = async (_, provider, code, proof, nonce) => {
    assert.equal(code, "provider-code");
    assert.equal(proof.length, 43);
    assert.equal(nonce.length, 43);
    return {
      subject,
      email: "demo@example.invalid",
      revoke: async () => {
        revocations++;
      },
    };
  };
  function request(path: string, data: object = {}, token?: string) {
    const headers: Record<string, string> = {
      "CF-Connecting-IP": "192.0.2.1",
      "Content-Type": "application/json",
    };
    if (token) headers.Authorization = "Bearer " + token;
    const callback = path.startsWith("callback/");
    const form = new URLSearchParams(data as Record<string, string>).toString();
    const get = path === "callback/google";
    if (callback) headers["Content-Type"] = "application/x-www-form-urlencoded";
    return new Request(
      origin + "/v1/account/" + path + (get ? "?" + form : ""),
      {
        method: get ? "GET" : "POST",
        headers,
        body: get ? undefined : callback ? form : JSON.stringify(data),
      }
    );
  }
  const call = (path: string, data: object = {}, token?: string) =>
    accountRoute(request(path, data, token), env, verify);
  async function begin(provider: Provider, token?: string) {
    const res = await call(
      token ? "delete-start" : "start",
      { provider },
      token
    );
    assert.equal(res.status, 200);
    const start = await res.json();
    const params = new URL(start.url).searchParams;
    assert.equal(params.has("code_challenge"), provider === "google");
    assert.equal(
      params.get("redirect_uri"),
      origin + "/v1/account/callback/" + provider
    );
    assert.ok(!start.url.includes(start.proof));
    return { state: params.get("state")!, proof: start.proof };
  }
  async function authorize(provider: Provider, token?: string) {
    const { state, proof } = await begin(provider, token);
    const body = { state, code: "provider-code" };
    const callback = await call("callback/" + provider, body);
    assert.equal(callback.status, 303);
    assert.equal((await call("callback/" + provider, body)).status, 400);
    const location = callback.headers.get("location")!;
    assert.match(location, /^com\.antinex\.login:\/\/return\/[\w-]{43}$/);
    return { ticket: location.split("/").at(-1), proof };
  }
  const finish = async (provider: Provider, token?: string) =>
    call(
      token ? "delete-finish" : "finish",
      await authorize(provider, token),
      token
    );
  return {
    db,
    env,
    request,
    call,
    begin,
    authorize,
    finish,
    other() {
      subject = "another";
    },
    revocations: () => revocations,
  };
}

test("Both providers create distinct profiles, resume, log out and delete only after reauthentication", async () => {
  const f = fixture();
  assert.equal(
    (await f.call("delete-start", { provider: "apple" })).status,
    401
  );
  const first = await f.authorize("apple");
  const pending = JSON.stringify(
    f.db.prepare("SELECT * FROM login_attempts").all()
  );
  for (const value of [first.ticket, first.proof, "provider-code"])
    assert.ok(!pending.includes(value));
  assert.equal(
    (await f.call("finish", { ...first, proof: "x".repeat(43) })).status,
    401
  );
  const a = await (await f.call("finish", first)).json();
  assert.equal((await f.call("finish", first)).status, 401);
  const b = await (await f.finish("google")).json();
  const c = await (await f.finish("apple")).json();
  assert.equal(f.db.prepare("SELECT * FROM accounts").all().length, 2);
  assert.notEqual(a.session, c.session);
  assert.ok(
    !JSON.stringify(f.db.prepare("SELECT * FROM sessions").all()).includes(
      a.session
    )
  );
  assert.equal((await f.call("logout", {}, a.session)).status, 200);
  assert.equal((await f.call("me", {}, a.session)).status, 401);
  assert.equal(
    (await f.call("start", { provider: "google" }, c.session)).status,
    403
  );
  assert.equal((await f.finish("apple", c.session)).status, 200);
  assert.equal(f.revocations(), 1);
  assert.equal((await f.call("me", {}, c.session)).status, 401);
  f.other();
  assert.equal((await f.finish("google", b.session)).status, 403);
  assert.equal((await f.call("me", {}, b.session)).status, 200);
  assert.equal(f.revocations(), 1);
});

test("Expired, cancelled, mixed and unsolicited flows fail closed without calling Agnes", async () => {
  const f = fixture();
  const login = await f.begin("apple");
  assert.equal(
    (await f.call("callback/google", { state: login.state, code: "fake" }))
      .status,
    400
  );
  const cancelled = await f.call("callback/apple", {
    state: login.state,
    error: "access_denied",
  });
  assert.equal(
    cancelled.headers.get("location"),
    "com.antinex.login://return/cancel"
  );
  const expired = await f.authorize("apple");
  f.db.exec("UPDATE login_attempts SET expires=0");
  assert.equal((await f.call("finish", expired)).status, 401);
  const pending = await f.authorize("google");
  assert.equal(
    (await f.call("finish", { ...pending, ticket: "x".repeat(43) })).status,
    403
  );
  assert.equal(f.db.prepare("SELECT * FROM accounts").all().length, 0);
  assert.equal(
    (await f.call("start", { provider: "google", message: "private" })).status,
    400
  );
  delete f.env.LOGIN_GOOGLE_SECRET;
  assert.equal(
    (
      await worker.fetch(
        f.request("start", { provider: "google" }),
        f.env as Parameters<typeof worker.fetch>[1]
      )
    ).status,
    503
  );
  f.env.PER_CLIENT.limit = async () => ({ success: false });
  assert.equal((await f.call("start", { provider: "apple" })).status, 429);
});

test("Signed Apple and Google assertions verify issuer, signature, audience, email, expiry and nonce", async (t) => {
  const { env } = fixture();
  const pair = await generateKeyPair("RS256");
  const apple = await generateKeyPair("ES256", { extractable: true });
  env.LOGIN_APPLE_PRIVATE_KEY = await exportPKCS8(apple.privateKey);
  const jwk = await exportJWK(pair.publicKey);
  let jwt = "",
    revoked = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      if (
        url.toString().includes("certs") ||
        url.toString().includes("/auth/keys")
      )
        return Response.json({ keys: [{ ...jwk, kid: "key" }] });
      if (url.toString().endsWith("/revoke")) {
        revoked++;
        return new Response("");
      }
      assert.ok(options.body instanceof URLSearchParams);
      return Response.json({
        id_token: jwt,
        access_token: "temporary",
        refresh_token: "temporary",
      });
    }
  );
  for (const p of ["google", "apple"] as const) {
    const sign = (changes: object) =>
      new SignJWT({
        sub: "test",
        nonce: "expected",
        email: "test@example.invalid",
        email_verified: true,
        iss:
          p === "google"
            ? "https://accounts.google.com"
            : "https://appleid.apple.com",
        aud: p === "google" ? "test-id" : "com.antinex.login",
        exp: Math.floor(Date.now() / 1000) + 300,
        ...changes,
      })
        .setProtectedHeader({ kid: "key", alg: "RS256" })
        .setIssuedAt()
        .sign(pair.privateKey);
    const check = () => exchange(env, p, "code", "proof", "expected");
    jwt = await sign({});
    const valid = await check();
    assert.equal(valid.email, "test@example.invalid");
    await valid.revoke();
    jwt = await sign({ email_verified: false });
    assert.equal((await check()).email, null);
    for (const change of [
      { iss: "wrong" },
      { nonce: "wrong" },
      { aud: "wrong" },
      { exp: 1 },
    ]) {
      jwt = await sign(change);
      await assert.rejects(check);
    }
    jwt = jwt.replace(/\.[^.]+$/, ".invalid");
    await assert.rejects(check);
  }
  assert.equal(revoked, 2);
});
