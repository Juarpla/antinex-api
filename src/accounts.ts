import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { CompactEncrypt, compactDecrypt } from "jose";
import { readBody, TooLarge } from "./case-review/body.ts";
import {
  exchange,
  providerConfig,
  type Provider,
  type LoginConfig,
} from "./login-provider.ts";

interface Statement {
  bind(...params: (string | number | null)[]): Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface AccountEnv extends LoginConfig {
  ACCOUNTS?: {
    prepare(sql: string): Statement;
    batch(queries: Statement[]): Promise<unknown>;
  };
  PER_CLIENT: { limit(input: { key: string }): Promise<{ success: boolean }> };
}
type User = {
  id: string;
  provider: Provider;
  subject: string;
  email: string | null;
};
type Attempt = {
  provider: Provider;
  nonce: string;
  sealed_code: string;
  deletion: string | null;
};
const random = () => randomBytes(32).toString("base64url");
const hash = (v: string) => createHash("sha256").update(v).digest("base64url");
const valid = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, value: object = {}) =>
  Response.json(value, { status, headers });
const back = (ticket: string) =>
  new Response(null, {
    status: 303,
    headers: { ...headers, Location: "com.antinex.login://return/" + ticket },
  });
const now = () => Math.floor(Date.now() / 1000);

export async function accountRoute(
  req: Request,
  env: AccountEnv,
  verify = exchange
) {
  const db = env.ACCOUNTS;
  const url = new URL(req.url);
  const path = url.pathname.slice("/v1/account/".length);
  const deleting = path === "delete-start" || path === "delete-finish";
  const callback =
    path === "callback/apple"
      ? "apple"
      : path === "callback/google"
      ? "google"
      : null;
  if (
    !deleting &&
    !callback &&
    !["start", "finish", "logout", "me"].includes(path)
  )
    return reply(404);
  if (req.method !== (callback === "google" ? "GET" : "POST"))
    return reply(405);
  if (callback !== "google" && url.search) return reply(400);
  const ip = req.headers.get("CF-Connecting-IP");
  if (!ip || !db) return reply(503);
  if (
    !(await env.PER_CLIENT.limit({ key: "account:" + path + ":" + ip })).success
  )
    return reply(429);
  if (req.headers.has("content-encoding")) return reply(415);
  if (
    req.method === "POST" &&
    req.headers.get("content-type")?.split(";")[0].toLowerCase() !==
      (callback ? "application/x-www-form-urlencoded" : "application/json")
  )
    return reply(415);
  let raw = "";
  try {
    if (req.body) raw = await readBody(req.body, callback ? 8192 : 512);
  } catch (e) {
    return reply(e instanceof TooLarge ? 413 : 400);
  }
  const sql = (q: string, ...values: (string | number | null)[]) =>
    db.prepare(q).bind(...values);
  if (callback) {
    const values =
      callback === "apple" ? new URLSearchParams(raw) : url.searchParams;
    const state = values.get("state");
    const code = values.get("code");
    if (!valid(state) || values.getAll("state").length !== 1) return reply(400);
    if (
      values.has("error") ||
      !code ||
      code.length > 2048 ||
      values.getAll("code").length !== 1
    ) {
      const found = await sql(
        "DELETE FROM login_attempts WHERE state=? AND provider=? AND sealed_code IS NULL RETURNING state",
        hash(state),
        callback
      ).first();
      return found ? back("cancel") : reply(400);
    }
    // Only the browser receives the decryption ticket. The initiating app
    // also needs its independent, in-memory verifier to claim the code.
    const ticket = randomBytes(32);
    const sealed = await new CompactEncrypt(new TextEncoder().encode(code))
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .encrypt(ticket);
    const found = await sql(
      "UPDATE login_attempts SET sealed_code=?, expires=? WHERE state=? AND provider=? AND expires>? AND sealed_code IS NULL RETURNING state",
      sealed,
      now() + 90,
      hash(state),
      callback,
      now()
    ).first();
    return found ? back(ticket.toString("base64url")) : reply(400);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return reply(400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return reply(400);
  const bearer = req.headers.get("Authorization");
  const token = bearer?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1];
  if (bearer !== null && !token) return reply(401);
  if (path === "logout") {
    if (!token) return reply(401);
    await sql("DELETE FROM sessions WHERE digest=?", hash(token)).run();
    return reply(200);
  }
  const user = token
    ? await sql(
        "SELECT a.* FROM accounts a JOIN sessions s ON a.id=s.account WHERE s.digest=? AND s.expires>?",
        hash(token),
        now()
      ).first<User>()
    : null;
  if (token && !user) return reply(401);
  if (path === "me")
    return user
      ? reply(200, { provider: user.provider, email: user.email })
      : reply(401);
  if (deleting && !user) return reply(401);
  if (!deleting && user) return reply(403);
  if (path === "start" || path === "delete-start") {
    const p = data.provider;
    if ((p !== "apple" && p !== "google") || Object.keys(data).length !== 1)
      return reply(400);
    if (user && user.provider !== p) return reply(403);
    const config = providerConfig(env, p);
    if (!config) return reply(503);
    const state = random(),
      proof = random(),
      nonce = random();
    await db.batch([
      sql("DELETE FROM login_attempts WHERE expires<=?", now()),
      sql("DELETE FROM sessions WHERE expires<=?", now()),
      sql(
        "INSERT INTO login_attempts(state,provider,challenge,nonce,deletion,expires) VALUES(?,?,?,?,?,?)",
        hash(state),
        p,
        hash(proof),
        nonce,
        user?.id ?? null,
        now() + 600
      ),
    ]);
    const params = new URLSearchParams({
      client_id: config.client_id,
      redirect_uri: config.redirect_uri,
      response_type: "code",
      state,
      nonce,
      ...(p === "apple"
        ? { scope: "email", response_mode: "form_post" }
        : {
            scope: "openid email",
            prompt: "select_account",
            code_challenge_method: "S256",
            code_challenge: hash(proof),
          }),
    });
    return reply(200, {
      proof,
      url: config.authorize + "?" + params.toString(),
    });
  }
  if (
    !valid(data.ticket) ||
    !valid(data.proof) ||
    Object.keys(data).length !== 2
  )
    return reply(400);
  const row = await sql(
    "DELETE FROM login_attempts WHERE challenge=? AND expires>? AND sealed_code IS NOT NULL AND deletion IS ? RETURNING provider,nonce,sealed_code,deletion",
    hash(data.proof),
    now(),
    user?.id ?? null
  ).first<Attempt>();
  if (!row) return reply(deleting ? 403 : 401);
  let identity;
  try {
    const { plaintext } = await compactDecrypt(
      row.sealed_code,
      Buffer.from(data.ticket, "base64url")
    );
    identity = await verify(
      env,
      row.provider,
      new TextDecoder().decode(plaintext),
      data.proof,
      row.nonce
    );
  } catch {
    return reply(403);
  }
  if (user) {
    // Deletion requires fresh sign-in with the same issuer AND subject.
    if (user.provider !== row.provider || user.subject !== identity.subject)
      return reply(403);
    await identity.revoke();
    await sql("DELETE FROM accounts WHERE id=?", user.id).run();
    return reply(200, { deleted: true });
  }
  const session = random(),
    expires = now() + 30 * 86400;
  await db.batch([
    sql(
      "INSERT INTO accounts(id,provider,subject,email,created_at) VALUES(?,?,?,?,?) ON CONFLICT(provider,subject) DO UPDATE SET email=COALESCE(excluded.email,accounts.email)",
      crypto.randomUUID(),
      row.provider,
      identity.subject,
      identity.email,
      now()
    ),
    sql(
      "INSERT INTO sessions(digest,account,expires) SELECT ?,id,? FROM accounts WHERE provider=? AND subject=?",
      hash(session),
      expires,
      row.provider,
      identity.subject
    ),
  ]);
  const account = await sql(
    "SELECT email FROM accounts WHERE provider=? AND subject=?",
    row.provider,
    identity.subject
  ).first<User>();
  return reply(200, {
    provider: row.provider,
    email: account?.email ?? null,
    session,
    expires,
  });
}
