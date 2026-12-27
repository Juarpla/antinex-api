import { ProviderLimited } from "./agnes.ts";
import { createServer } from "node:http";
import { parseSummary } from "./contract.ts";
import {
  opinion,
  type Summary,
  type Opinion,
} from "../../contracts/opinion.ts";

type Provider = (summary: Summary, signal: AbortSignal) => Promise<Opinion>;
export function service(
  provider: Provider,
  {
    timeoutMs = 8000,
    perMinute = 6,
    globalPerMinute = 60,
    concurrent = 4,
  } = {},
) {
  // Counters only. Do not trust client-supplied proxy headers.
  const counts = new Map<string, number>();
  let used = 0,
    active = 0;
  function allow(peer: string) {
    const count = counts.get(peer) ?? 0;
    if (count >= perMinute || active >= concurrent || used >= globalPerMinute)
      return false;
    counts.set(peer, count + 1);
    used++;
    return true;
  }
  const server = createServer(
    { maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
    async (req, res) => {
      function reply(status: number, data?: Opinion) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          Connection: "close",
        });
        res.end(data ? JSON.stringify(data) : "{}");
      }
      if (req.url !== "/v1/case-review") return reply(404);
      if (req.method !== "POST") return reply(405);
      if (
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
          req.headers["content-type"] ?? "",
        ) ||
        req.headers["content-encoding"]
      )
        return reply(415);
      if (Number(req.headers["content-length"]) > 256) return reply(413);
      let summary: Summary | undefined;
      try {
        let size = 0;
        const parts: Buffer[] = [];
        for await (const part of req.iterator({ destroyOnReturn: false })) {
          size += part.length;
          if (size > 256) return reply(413);
          parts.push(part);
        }
        const raw = Buffer.concat(parts).toString("utf8");
        summary = parseSummary(raw);
      } catch {
        return reply(400);
      }
      if (!summary) return reply(400);
      if (!allow(req.socket.remoteAddress ?? "unknown")) return reply(429);
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      res.once("close", () => abort.abort());
      active++;
      try {
        const review = opinion(await provider(summary, abort.signal), summary);
        if (abort.signal.aborted) return reply(504);
        if (!review) return reply(502);
        return reply(200, review);
      } catch (error) {
        if (error instanceof ProviderLimited) return reply(429);
        // Never serialize exceptions, prompts, network headers or provider output.
        reply(abort.signal.aborted ? 504 : 502);
      } finally {
        active--;
        clearTimeout(timer);
      }
    },
  );
  // Expire even the last peer after an idle period.
  const reset = setInterval(() => {
    counts.clear();
    used = 0;
  }, 60000).unref();
  server.once("close", () => clearInterval(reset));
  server.maxConnections = 64;
  server.setTimeout(12000);
  return server;
}
