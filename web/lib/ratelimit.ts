const MAX_KEYS = 10_000;

/** In-memory sliding-window limiter (one Next.js server process). */
export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();
  private checks = 0;

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private now: () => number = Date.now,
  ) {}

  /** Records a hit for `key`; returns seconds to wait when over the limit, else 0. */
  check(key: string): number {
    const now = this.now();
    const hits = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (hits.length >= this.limit) {
      this.hits.set(key, hits);
      return Math.ceil((hits[0] + this.windowMs - now) / 1000);
    }
    hits.push(now);
    this.hits.set(key, hits);
    if (++this.checks % 1000 === 0 || this.hits.size > MAX_KEYS) {
      for (const [k, v] of this.hits) {
        if (!v.length || v[v.length - 1] <= now - this.windowMs) this.hits.delete(k);
      }
      if (this.hits.size > MAX_KEYS) {
        let drop = this.hits.size - MAX_KEYS;
        for (const k of this.hits.keys()) {
          this.hits.delete(k);
          if (--drop <= 0) break;
        }
      }
    }
    return 0;
  }
}

/** Parses "20/600" (messages per seconds). */
export function parseLimit(spec: string | undefined, fallback = "20/600"): { limit: number; windowMs: number } {
  const [limit, seconds] = (spec || fallback).split("/").map(Number);
  if (!(limit > 0) || !(seconds > 0)) return parseLimit(undefined, fallback);
  return { limit, windowMs: seconds * 1000 };
}

function defaultTrustedHops(): number {
  const raw = Number(process.env.TRUST_PROXY_HOPS ?? 1);
  return Number.isInteger(raw) && raw >= 1 ? raw : 1;
}

/** Who a request counts against: the signed-in user, else the client IP.
 * Behind a trusted proxy/Cloudflare Tunnel, prefers CF-Connecting-IP, otherwise takes the
 * right-most untrusted X-Forwarded-For hop so spoofed left-most headers cannot bypass limits. */
export function clientKey(
  headers: Headers,
  user: string | null,
  trustProxy: boolean,
  trustedHops: number = defaultTrustedHops(),
): string {
  if (user) return `user:${user}`;
  if (!trustProxy) return "ip:local";
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return `ip:${cfIp}`;
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) {
      const idx = Math.max(0, parts.length - Math.max(1, trustedHops));
      return `ip:${parts[idx]}`;
    }
  }
  return "ip:local";
}
