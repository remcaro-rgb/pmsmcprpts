import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USER_HEADER, seal } from "./auth";
import { ACCESS_PURPOSE, bearerToken, deviceTokens } from "./devices";
import { proxy } from "../proxy";

const SECRET = "x".repeat(32);

beforeEach(() => {
  vi.stubEnv("WEB_AUTH", "password");
  vi.stubEnv("WEB_SESSION_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const get = (path: string, headers: Record<string, string> = {}) =>
  proxy(new NextRequest(`http://localhost:5050${path}`, { headers }));
/** Who proxy.ts tells the route handlers is asking. */
const userOf = (res: Response) => res.headers.get(`x-middleware-request-${USER_HEADER}`);

describe("bearerToken", () => {
  it("reads only bearer tokens", () => {
    expect(bearerToken("Bearer abc.def")).toBe("abc.def");
    expect(bearerToken("bearer  abc ")).toBe("abc");
    for (const other of [null, "", "Basic abc", "Bearer", "Bearer a b"]) expect(bearerToken(other)).toBeUndefined();
  });
});

describe("access tokens in proxy.ts", () => {
  it("let a phone in as its user", async () => {
    const token = await seal(SECRET, ACCESS_PURPOSE, { email: "ana@hotel.example" }, 60);
    const res = await get("/api/overview", { authorization: `Bearer ${token}`, [USER_HEADER]: "admin@hotel.example" });
    expect(res.status).toBe(200);
    expect(userOf(res)).toBe("ana@hotel.example");
  });

  it("are refused when expired, made for something else or invented", async () => {
    const expired = await seal(SECRET, ACCESS_PURPOSE, { email: "ana@hotel.example" }, -60);
    const cookie = await seal(SECRET, "session", { email: "ana@hotel.example" }, 60);
    const foreign = await seal("y".repeat(32), ACCESS_PURPOSE, { email: "ana@hotel.example" }, 60);
    for (const token of [expired, cookie, foreign, "nonsense"]) {
      const res = await get("/api/overview", { authorization: `Bearer ${token}` });
      expect(res.status).toBe(401);
      expect((await res.json()).detail).toBe("Sign in to continue.");
    }
  });

  it("aren't needed for the app's settings, only for the rest", async () => {
    expect((await get("/api/app-config")).status).toBe(200);
    expect(userOf(await get("/api/app-config", { [USER_HEADER]: "ana@hotel.example" }))).toBeNull();
    expect((await get("/api/me")).status).toBe(401);
  });
});

describe("deviceTokens", () => {
  const ask = () => deviceTokens(new Request("http://localhost:5050/auth/device"), "/api/auth/devices", { login: "ana" });

  it("gives a phone a token that proxy.ts takes, and the agent's renewal token", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ email: "ana@hotel.example", token: "dev.secret" }, { status: 201 }));
    const tokens = await (await ask()).json();
    expect(tokens).toMatchObject({ expires_in: 900, refresh_token: "dev.secret" });
    expect(userOf(await get("/api/me", { authorization: `Bearer ${tokens.access_token}` }))).toBe("ana@hotel.example");
  });

  it("says why it can't", async () => {
    for (const [status, seen, detail] of [
      [401, 401, "Wrong email or password."], [422, 401, "Wrong email or password."],
      [429, 429, "Too many attempts. Try again in 15 minutes."], [500, 502, "Sign-in isn't available right now. Try again shortly."],
    ] as const) {
      vi.stubGlobal("fetch", async () => new Response("{}", { status }));
      const res = await ask();
      expect([res.status, (await res.json()).detail]).toEqual([seen, detail]);
    }
    vi.stubEnv("WEB_AUTH", "");
    expect((await ask()).status).toBe(404);
  });
});
