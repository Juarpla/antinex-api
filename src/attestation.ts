import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { verifyAssertion, verifyAttestation } from "node-app-attest";
import { readBody } from "./case-review/body.ts";

export interface Settings {
  APPLE_TEAM_ID?: string;
  PLAY_CERT_SHA256?: string;
  PLAY_SERVICE_ACCOUNT?: string;
}
export type Identity = { platform: "android" | "ios"; id: string };
export type Registration = { publicKey: string; signCount: number };
const appId = "com.antinex";
const digest = (raw: string) =>
  createHash("sha256").update(raw).digest("base64url");
export function identity(headers: Headers): Identity | null {
  const platform = headers.get("X-Antinex-Platform");
  const id = headers.get("X-Antinex-Installation") ?? "";
  if (
    (platform !== "ios" && platform !== "android") ||
    !/^[a-zA-Z0-9_-]{43}$/.test(id) ||
    Buffer.from(id, "base64url").toString("base64url") !== id
  )
    return null;
  return { platform, id };
}
export function enabled(env: Settings, platform: Identity["platform"]) {
  return platform === "ios"
    ? /^[A-Z0-9]{10}$/.test(env.APPLE_TEAM_ID ?? "")
    : !!env.PLAY_SERVICE_ACCOUNT &&
        /^[A-Za-z0-9_-]{43}$/.test(env.PLAY_CERT_SHA256 ?? "");
}
export function clientData(who: Identity, nonce: string, body: string) {
  return ["antinex-review-v1", who.platform, who.id, nonce, body].join("\n");
}
export function objectName(who: Identity) {
  return digest(who.platform + ":" + who.id);
}

const oauth = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/playintegrity";
async function post(
  url: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body,
    signal,
    redirect: "manual",
    cache: "no-store",
  });
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    throw Error("verification unavailable");
  }
  return JSON.parse(await readBody(res.body, 16384));
}

// Only the server holds these credentials. Never accept a token URI from JSON.
let cached: { email: string; expires: number; token: string } | undefined;
async function googleAccess(account: string, signal: AbortSignal) {
  const { client_email: email, private_key: key } = JSON.parse(account);
  if (
    typeof email !== "string" ||
    !email.endsWith(".gserviceaccount.com") ||
    typeof key !== "string"
  )
    throw Error();
  if (cached?.email === email && cached.expires > Date.now())
    return cached.token;
  const assertion = await new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(email)
    .setAudience(oauth)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(await importPKCS8(key, "RS256"));
  const data = await post(
    oauth,
    { "Content-Type": "application/x-www-form-urlencoded" },
    new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
    signal,
  );
  if (typeof data.access_token !== "string") throw Error();
  cached = {
    email,
    expires: Date.now() + Math.min(3000, Number(data.expires_in) - 60) * 1000,
    token: data.access_token,
  };
  return cached.token;
}
type Verdict = {
  requestDetails?: {
    requestPackageName?: string;
    timestampMillis?: string;
    requestHash?: string;
  };
  appIntegrity?: {
    appRecognitionVerdict?: string;
    packageName?: string;
    certificateSha256Digest?: string[];
  };
  accountDetails?: { appLicensingVerdict?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
  testingDetails?: { isTestingResponse?: boolean };
};
export function checkPlay(
  data: Verdict,
  expected: string,
  cert: string,
  now: number,
) {
  const req = data?.requestDetails,
    app = data?.appIntegrity;
  const age = now - Number(req?.timestampMillis);
  return (
    req?.requestPackageName === appId &&
    req.requestHash === expected &&
    age >= -10000 &&
    age <= 120000 &&
    app?.appRecognitionVerdict === "PLAY_RECOGNIZED" &&
    app.packageName === appId &&
    Array.isArray(app.certificateSha256Digest) &&
    app.certificateSha256Digest.some((d) => d.replace(/=+$/, "") === cert) &&
    data.accountDetails?.appLicensingVerdict === "LICENSED" &&
    Array.isArray(data.deviceIntegrity?.deviceRecognitionVerdict) &&
    data.deviceIntegrity.deviceRecognitionVerdict.includes(
      "MEETS_DEVICE_INTEGRITY",
    ) &&
    !data.testingDetails?.isTestingResponse
  );
}
export async function authenticate(
  env: Settings,
  who: Identity,
  proof: string,
  payload: string,
  prior?: Registration,
): Promise<Registration | false | true> {
  if (!enabled(env, who.platform) || !proof || proof.length > 16384)
    return false;
  if (who.platform === "android") {
    if (!/^[A-Za-z0-9_.=-]+$/.test(proof)) return false;
    const signal = AbortSignal.timeout(5500);
    const access = await googleAccess(env.PLAY_SERVICE_ACCOUNT!, signal);
    const data = await post(
      "https://playintegrity.googleapis.com/v1/" +
        appId +
        ":decodeIntegrityToken",
      {
        Authorization: "Bearer " + access,
        "Content-Type": "application/json",
      },
      JSON.stringify({ integrity_token: proof }),
      signal,
    );
    return checkPlay(
      data.tokenPayloadExternal,
      digest(payload),
      env.PLAY_CERT_SHA256!,
      Date.now(),
    );
  }
  try {
    const bytes = Buffer.from(proof, "base64");
    if (bytes.toString("base64") !== proof) return false;
    const ids = { teamIdentifier: env.APPLE_TEAM_ID!, bundleIdentifier: appId };
    if (prior) {
      const { signCount } = verifyAssertion({
        ...ids,
        ...prior,
        assertion: bytes,
        payload,
      });
      return { publicKey: prior.publicKey, signCount };
    }
    const { publicKey, environment } = verifyAttestation({
      ...ids,
      attestation: bytes,
      keyId: Buffer.from(who.id, "base64url").toString("base64"),
      challenge: payload,
      allowDevelopmentEnvironment: false,
    });
    return environment === "production" ? { publicKey, signCount: 0 } : false;
  } catch {
    return false;
  }
}
