import { agnes } from "./case-review/agnes.ts";
import { readBody, TooLarge } from "./case-review/body.ts";
import { parseSummary } from "./case-review/contract.ts";

interface Env {
  AGNES_API_KEY?: string;
  REVIEW_TOKEN_SHA256?: string;
  AGNES_DAILY_LIMIT: string;
  PER_CLIENT: { limit(input: { key: string }): Promise<{ success: boolean }> };
  BUDGET: {
    getByName(name: string): {
      fetch(url: string, init: RequestInit): Promise<Response>;
    };
  };
}
function reply(status: number, value: object = {}) {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
// Temporary operator access only. Never embed the token in mobile builds.
async function authorized(request: Request, expected: string) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(
    request.headers.get("Authorization") ?? "",
  );
  if (!match) return false;
  const bytes = new TextEncoder().encode(match[1]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join("") === expected;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(req.url);
      if (
        url.protocol !== "https:" &&
        !["localhost", "127.0.0.1"].includes(url.hostname)
      )
        return reply(400);
      if (url.search || url.pathname !== "/v1/case-review") return reply(404);
      if (req.method !== "POST") return reply(405);
      if (
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
          req.headers.get("content-type") ?? "",
        ) ||
        req.headers.has("content-encoding")
      )
        return reply(415);
      if (Number(req.headers.get("content-length")) > 256) return reply(413);
      if (!req.body) return reply(400);
      let raw;
      try {
        raw = await readBody(req.body, 256);
      } catch (e) {
        return reply(e instanceof TooLarge ? 413 : 400);
      }
      const summary = parseSummary(raw);
      if (!summary) return reply(400);
      const expected = env.REVIEW_TOKEN_SHA256;
      if (!expected || !/^[a-f0-9]{64}$/.test(expected)) return reply(503);
      if (!(await authorized(req, expected))) return reply(401);
      if (!env.AGNES_API_KEY?.trim()) return reply(503);
      const ip = req.headers.get("CF-Connecting-IP");
      if (!ip) return reply(503);
      if (!(await env.PER_CLIENT.limit({ key: ip })).success) return reply(429);
      // The object receives a freshly constructed request, never the user's headers.
      return await env.BUDGET.getByName("global-v1").fetch(
        "https://review.internal/",
        {
          method: "POST",
          body: JSON.stringify(summary),
        },
      );
    } catch {
      return reply(503);
    }
  },
};

type Quota = { day: number; total: number; minute: number; count: number };
type Store = {
  get(key: string): Promise<Quota | undefined>;
  put(key: string, value: Quota): Promise<void>;
};
type State = {
  storage: {
    transaction(fn: (tx: Store) => Promise<boolean>): Promise<boolean>;
  };
};

// Single SQLite-backed object for all regions. Transactions serialize quota
// updates. Store counters only. Failed provider calls still consume one attempt.
export class AgnesBudget {
  private state: State;
  private env: Env;
  private active = 0;
  constructor(state: State, env: Env) {
    this.state = state;
    this.env = env;
  }
  async fetch(req: Request): Promise<Response> {
    const summary = parseSummary(await req.text());
    if (!summary) return reply(400);
    const key = this.env.AGNES_API_KEY?.trim();
    const cap = Number(this.env.AGNES_DAILY_LIMIT);
    if (!key || !Number.isSafeInteger(cap) || cap < 1) return reply(503);
    if (this.active >= 4) return reply(429);
    this.active++;
    try {
      const allowed = await this.state.storage.transaction(async (tx) => {
        const old = await tx.get("usage");
        const minute = Math.floor(Date.now() / 60000);
        const day = Math.floor(minute / 1440);
        const count = old?.minute === minute ? old.count : 0;
        const total = old?.day === day ? old.total : 0;
        if (total >= cap || count >= 60) return false;
        await tx.put("usage", {
          day,
          minute,
          total: total + 1,
          count: count + 1,
        });
        return true;
      });
      if (!allowed) return reply(429);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const review = agnes(key, (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set("CF-Connecting-IP", "0.0.0.0");
          headers.set("X-Real-IP", "0.0.0.0");
          // This compatibility date supports manual redirects. The adapter
          // rejects every non-200 response without following the Location.
          return fetch(url, { ...init, headers, redirect: "manual" });
        });
        const answer = await review(summary, controller.signal);
        return controller.signal.aborted ? reply(504) : reply(200, answer);
      } catch {
        return reply(controller.signal.aborted ? 504 : 502);
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return reply(503);
    } finally {
      this.active--;
    }
  }
}
