import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_HEADER, USER_HEADER, seal } from "./auth";
import { ACCESS_PURPOSE, bearerToken, deviceRoute, deviceTokens } from "./devices";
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
/** Who proxy.ts tells the route handlers is asking, and in which session. */
const userOf = (res: Response) => res.headers.get(`x-middleware-request-${USER_HEADER}`);
const sessionOf = (res: Response) => res.headers.get(`x-middleware-request-${SESSION_HEADER}`);

describe("bearerToken", () => {
  it("reads only bearer tokens", () => {
    expect(bearerToken("Bearer abc.def")).toBe("abc.def");
    expect(bearerToken("bearer  abc ")).toBe("abc");
    for (const other of [null, "", "Basic abc", "Bearer", "Bearer a b"]) expect(bearerToken(other)).toBeUndefined();
  });
});

describe("access tokens in proxy.ts", () => {
  it("let a phone in as its user", async () => {
    const token = await seal(SECRET, ACCESS_PURPOSE, { email: "ana@hotel.example", v: "7.1" }, 60);
    const res = await get("/api/overview", { authorization: `Bearer ${token}`, [USER_HEADER]: "admin@hotel.example" });
    expect(res.status).toBe(200);
    expect([userOf(res), sessionOf(res)]).toEqual(["ana@hotel.example", "7.1"]);
  });

  it("are refused when expired, made for something else or invented", async () => {
    const expired = await seal(SECRET, ACCESS_PURPOSE, { email: "ana@hotel.example", v: "7.1" }, -60);
    const cookie = await seal(SECRET, "session", { email: "ana@hotel.example", v: "7.1" }, 60);
    const noSession = await seal(SECRET, ACCESS_PURPOSE, { email: "ana@hotel.example" }, 60);
    const foreign = await seal("y".repeat(32), ACCESS_PURPOSE, { email: "ana@hotel.example", v: "7.1" }, 60);
    for (const token of [expired, cookie, noSession, foreign, "nonsense"]) {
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

describe("a phone's sign-in", () => {
  const post = (body: unknown) => new Request("http://localhost:5050/auth/device", { method: "POST", body: JSON.stringify(body) });
  const password = deviceRoute(null, ["login", "device"], (body, e) => ({ path: "verify", body, refusals: { 401: e.invalid, 429: e.locked } }));
  const code = deviceRoute("code", ["code"], (body, e) => ({ path: "code", body, refusals: { 401: e.code } }));
  /** The agent, as far as the test goes; `asked` is what it got. */
  const agent = (status: number, answer: unknown = {}) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(answer, { status }));
    vi.stubGlobal("fetch", fetch);
    return () => JSON.parse(String(fetch.mock.lastCall![1].body));
  };
  const ana = { email: "ana@hotel.example", session: "7.1" };

  it("gives a token that proxy.ts takes, and the agent's renewal token", async () => {
    agent(200, { ...ana, next: null, token: "dev.secret" });
    const tokens = await (await password(post({ login: "ana" }))).json();
    expect(tokens).toMatchObject({ expires_in: 900, refresh_token: "dev.secret" });
    const res = await get("/api/me", { authorization: `Bearer ${tokens.access_token}` });
    expect([userOf(res), sessionOf(res)]).toEqual([ana.email, ana.session]);
  });

  it("with 2FA gives nothing to get in with until the code is right", async () => {
    agent(200, { ...ana, next: "code" });
    const answer = await (await password(post({ login: "ana", device: "iPhone 17" }))).json();
    expect(answer).toEqual({ next: "code", email: ana.email, step: expect.any(String) });
    expect((await get("/api/me", { authorization: `Bearer ${answer.step}` })).status).toBe(401);

    const asked = agent(401);
    const wrong = await code(post({ step: answer.step, code: "000000" }));
    expect([wrong.status, (await wrong.json()).detail]).toEqual([401, expect.stringContaining("That code isn't right")]);
    // Whose sign-in it is comes from the sealed step, whatever else the phone says.
    expect(asked()).toMatchObject({ ...ana, device: "iPhone 17", code: "000000" });
    await code(post({ step: answer.step, code: "1", email: "admin@hotel.example" }));
    expect(asked().email).toBe(ana.email);

    agent(200, { ...ana, next: null, token: "dev.secret" });
    expect((await code(post({ step: answer.step, code: "123456" }))).status).toBe(200);
  });

  it("asks to start again without the step before", async () => {
    agent(200, { ...ana, next: "password" });
    const { step } = await (await password(post({ login: "ana" }))).json();
    const asked = agent(200, { ...ana, next: null, token: "dev.secret" });
    for (const other of [step, "nonsense", undefined, await seal(SECRET, "sign-in-step", { ...ana, next: "code" }, 60)]) {
      expect((await code(post({ step: other, code: "123456" }))).status).toBe(410);
    }
    expect(asked).toThrow(); // it wasn't asked
  });

  it("says why it can't", async () => {
    for (const [status, seen, detail] of [
      [401, 401, "Wrong email or password."], [422, 401, "Wrong email or password."],
      [429, 429, "Too many attempts. Try again in 15 minutes."], [500, 502, "Sign-in isn't available right now. Try again shortly."],
    ] as const) {
      agent(status);
      const res = await password(post({ login: "ana" }));
      expect([res.status, (await res.json()).detail]).toEqual([seen, detail]);
    }
    vi.stubEnv("WEB_AUTH", "");
    expect((await deviceTokens(post({}), "verify", {}, {})).status).toBe(404);
  });
});
