import { randomBytes } from "node:crypto";
import {
  authenticate,
  clientData,
  identity,
  type Registration,
  type Settings,
} from "./attestation.ts";
import { parseSummary } from "./case-review/contract.ts";
import { opinion } from "../contracts/opinion.ts";

type Namespace = {
  getByName(name: string): {
    fetch(url: string, init: RequestInit): Promise<Response>;
  };
};
export interface MobileEnv extends Settings {
  INSTALLATIONS: Namespace;
  BUDGET: Namespace;
  FREE_REVIEWS_PER_DAY: string;
  FREE_TOKENS_PER_DAY: string;
}
type Usage = {
  day: number;
  attempts: number;
  spent: number;
  estimated: number;
};
type RecordState = {
  registration?: Registration;
  nonce?: string;
  until?: number;
  usage?: Usage;
};
type State = {
  storage: {
    get(key: string): Promise<RecordState | undefined>;
    put(key: string, value: RecordState): Promise<void>;
    setAlarm(when: number): Promise<void>;
    deleteAll(): Promise<void>;
  };
};
const dayMs = 86400000;
export const reserveTokens = 1024;
const response = (
  code: number,
  value: object = {},
  headers: Record<string, string> = {},
) =>
  Response.json(value, {
    status: code,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
function exhausted(now: number) {
  return response(
    429,
    {},
    {
      "X-Antinex-Limit": "daily",
      "Retry-After": String(Math.ceil((dayMs - (now % dayMs)) / 1000)),
    },
  );
}
export function allowance(env: MobileEnv, usage: Usage) {
  const calls = Number(env.FREE_REVIEWS_PER_DAY),
    tokens = Number(env.FREE_TOKENS_PER_DAY);
  return (
    Number.isSafeInteger(calls) &&
    Number.isSafeInteger(tokens) &&
    usage.attempts < calls &&
    usage.spent + reserveTokens <= tokens
  );
}

// One SQLite-backed object per installation. All network awaits are guarded
// against interleaving. Durable reservations survive an interrupted fetch.
export class InstallReview {
  private state: State;
  private env: MobileEnv;
  private busy = false;
  constructor(state: State, env: MobileEnv) {
    this.state = state;
    this.env = env;
  }
  async alarm() {
    if (this.busy) {
      await this.state.storage.setAlarm(Date.now() + 300000);
      return;
    }
    await this.state.storage.deleteAll();
  }
  async fetch(req: Request): Promise<Response> {
    if (this.busy) return response(429);
    this.busy = true;
    try {
      return await this.process(req);
    } catch {
      return response(503);
    } finally {
      this.busy = false;
    }
  }
  private async process(req: Request) {
    const who = identity(req.headers);
    if (!who) return response(401);
    const store = this.state.storage;
    const data = (await store.get("record")) ?? {};
    const now = Date.now(),
      day = Math.floor(now / dayMs);
    if (new URL(req.url).pathname === "/challenge") {
      if (data.usage?.day === day && !allowance(this.env, data.usage))
        return exhausted(now);
      data.nonce = randomBytes(32).toString("base64url");
      data.until = now + 120000;
      if (!data.registration && !data.usage) await store.setAlarm(now + 180000);
      await store.put("record", data);
      return response(200, {
        nonce: data.nonce,
        enroll: who.platform === "ios" && !data.registration,
      });
    }
    const raw = await req.text(),
      summary = parseSummary(raw);
    if (!summary) return response(400);
    if (
      !data.nonce ||
      data.nonce !== req.headers.get("X-Antinex-Nonce") ||
      !data.until ||
      data.until <= now
    )
      return response(401);
    const payload = clientData(who, data.nonce, raw);
    delete data.nonce;
    delete data.until;
    await store.put("record", data);
    const proof = req.headers.get("X-Antinex-Proof") ?? "";
    const valid = await authenticate(
      this.env,
      who,
      proof,
      payload,
      data.registration,
    );
    if (!valid) return response(401);
    if (valid !== true) data.registration = valid;
    const at = Date.now(),
      utc = Math.floor(at / dayMs);
    const usage =
      data.usage?.day === utc
        ? data.usage
        : { day: utc, attempts: 0, spent: 0, estimated: 0 };
    if (!allowance(this.env, usage)) {
      await store.put("record", data);
      return exhausted(at);
    }
    // Reserve the full bounded cost. An uncertain failure keeps the reservation.
    usage.attempts++;
    usage.spent += reserveTokens;
    usage.estimated += reserveTokens;
    data.usage = usage;
    await store.setAlarm(at + (data.registration ? 90 : 2) * dayMs);
    await store.put("record", data);
    const result = await this.env.BUDGET.getByName("global-v1").fetch(
      "https://review.internal/",
      {
        method: "POST",
        body: JSON.stringify(summary),
        headers: { "X-Antinex-Meter": "1" },
      },
    );
    const actual = Number(result.headers.get("X-Usage-Tokens"));
    if (result.status === 429 || result.status === 503) {
      usage.attempts--;
      usage.spent -= reserveTokens;
      usage.estimated -= reserveTokens;
    } else if (Number.isSafeInteger(actual) && actual > 0) {
      usage.spent += actual - reserveTokens;
      usage.estimated -= reserveTokens;
    }
    await store.put("record", data);
    if (
      result.status === 429 &&
      result.headers.get("X-Antinex-Limit") === "daily"
    )
      return exhausted(Date.now());
    if (result.status !== 200) return response(result.status);
    const checked = opinion(await result.json(), summary);
    return checked ? response(200, checked) : response(502);
  }
}
