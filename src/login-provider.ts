import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT } from "jose";
import { readBody } from "./case-review/body.ts";

export type Provider = "apple" | "google";
export interface LoginConfig {
  LOGIN_APPLE_PRIVATE_KEY?: string;
  LOGIN_APPLE_TEAM?: string;
  LOGIN_APPLE_KEY_ID?: string;
  LOGIN_GOOGLE_ID?: string;
  LOGIN_GOOGLE_SECRET?: string;
}
export const origin = "https://antinex-api.juarpla.workers.dev";
const apple = "https://appleid.apple.com";
const google = "https://accounts.google.com";
const keys = {
  apple: createRemoteJWKSet(new URL(apple + "/auth/keys")),
  google: createRemoteJWKSet(
    new URL("https://www.googleapis.com/oauth2/v3/certs")
  ),
};
export function providerConfig(env: LoginConfig, provider: Provider) {
  const redirect_uri = origin + "/v1/account/callback/" + provider;
  if (provider === "google") {
    if (!env.LOGIN_GOOGLE_ID || !env.LOGIN_GOOGLE_SECRET) return null;
    return {
      client_id: env.LOGIN_GOOGLE_ID,
      redirect_uri,
      authorize: google + "/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
    };
  }
  if (
    !env.LOGIN_APPLE_PRIVATE_KEY ||
    !env.LOGIN_APPLE_KEY_ID ||
    !env.LOGIN_APPLE_TEAM
  )
    return null;
  return {
    client_id: "com.antinex.login",
    redirect_uri,
    authorize: apple + "/auth/authorize",
    token: apple + "/auth/token",
  };
}

async function clientSecret(env: LoginConfig, client: string) {
  const key = await importPKCS8(env.LOGIN_APPLE_PRIVATE_KEY!, "ES256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: env.LOGIN_APPLE_KEY_ID })
    .setIssuer(env.LOGIN_APPLE_TEAM!)
    .setSubject(client)
    .setAudience(apple)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);
}

async function post(url: string, fields: Record<string, string>) {
  const response = await fetch(url, {
    method: "POST",
    body: new URLSearchParams(fields),
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "CF-Connecting-IP": "0.0.0.0",
      "X-Real-IP": "0.0.0.0",
    },
    signal: AbortSignal.timeout(6500),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error("provider");
  }
  return response.body ? readBody(response.body, 16384) : "";
}

// OAuth tokens are used only inside this exchange. Never log, return or store them.
export async function exchange(
  env: LoginConfig,
  provider: Provider,
  code: string,
  proof: string,
  nonce: string,
  getKey = keys[provider]
) {
  const { client_id, redirect_uri, token } = providerConfig(env, provider)!;
  const client_secret =
    provider === "apple"
      ? await clientSecret(env, client_id)
      : env.LOGIN_GOOGLE_SECRET!;
  const result = JSON.parse(
    await post(token, {
      client_id,
      client_secret,
      redirect_uri,
      grant_type: "authorization_code",
      code,
      ...(provider === "google" ? { code_verifier: proof } : {}),
    })
  );
  const { payload } = await jwtVerify(result.id_token, getKey, {
    issuer: provider === "apple" ? apple : [google, "accounts.google.com"],
    audience: client_id,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "iat", "sub", "nonce"],
    maxTokenAge: "10m",
    clockTolerance: 5,
  });
  if (
    payload.nonce !== nonce ||
    typeof payload.sub !== "string" ||
    !payload.sub ||
    payload.sub.length > 255 ||
    payload.aud !== client_id ||
    (payload.azp !== undefined && payload.azp !== client_id)
  )
    throw Error("identity");
  const email =
    (payload.email_verified === true || payload.email_verified === "true") &&
    typeof payload.email === "string" &&
    /^[^\s@]+@[^\s@]+$/.test(payload.email) &&
    payload.email.length <= 320
      ? payload.email
      : null;
  return {
    subject: payload.sub,
    email,
    async revoke() {
      if (provider === "apple") {
        if (typeof result.refresh_token !== "string" || !result.refresh_token)
          throw Error("revocation");
        await post(apple + "/auth/revoke", {
          client_id,
          client_secret,
          token: result.refresh_token,
          token_type_hint: "refresh_token",
        });
      } else {
        if (typeof result.access_token !== "string" || !result.access_token)
          throw Error("revocation");
        await post("https://oauth2.googleapis.com/revoke", {
          token: result.access_token,
        });
      }
    },
  };
}
