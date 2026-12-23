import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as code } from "@/app/auth/code/route";
import { POST as newPassword } from "@/app/auth/new-password/route";
import { POST as password } from "@/app/auth/password/route";
import { POST as reset } from "@/app/auth/reset/route";
import { POST as account } from "@/app/api/account/[...path]/route";
import { proxy } from "@/proxy";
import { SESSION_COOKIE, STEP_COOKIE, seal, unseal } from "./auth";

const SECRET = "x".repeat(32);
const SITE = "http://localhost:5050";
let agent: { status: number; body: object };
let asked: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[];

beforeEach(() => {
  vi.stubEnv("WEB_AUTH", "password");
  vi.stubEnv("WEB_SESSION_SECRET", SECRET);
  asked = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return Response.json(agent.body, { status: agent.status });
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const post = (path: string, form: Record<string, string>, cookies: Record<string, string> = {}) =>
  new NextRequest(`${SITE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; "),
    },
    body: new URLSearchParams(form).toString(),
  });
const answers = (status: number, body: object = {}) => (agent = { status, body });
const where = (r: Response) => r.headers.get("location")!.replace(SITE, "");
const cookie = (r: Response, name: string) =>
  r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1).split(";")[0];
const step = (next: string, returnTo = "/") =>
  seal(SECRET, "sign-in-step", { email: "ann@hotel.example", session: "7.0", next, returnTo }, 60);

describe("signing in with a password", () => {
  it("opens a session that names the account's session", async () => {
    answers(200, { email: "ann@hotel.example", session: "7.0", next: null });
    const r = await password(post("/auth/password", { login: "ann", password: "secret", returnTo: "/admin" }));
    expect(where(r)).toBe("/admin");
    expect(await unseal(SECRET, "session", cookie(r, SESSION_COOKIE))).toMatchObject({ email: "ann@hotel.example", v: "7.0" });
  });

  it.each([["code", "/login/code"], ["password", "/login/new-password"]])("opens none while the %s is missing", async (next, page) => {
    answers(200, { email: "ann@hotel.example", session: "7.0", next });
    const r = await password(post("/auth/password", { login: "ann", password: "secret" }));
    expect(where(r)).toBe(page);
    expect(cookie(r, SESSION_COOKIE)).toBeUndefined();
    // What it remembers isn't a session.
    const pending = cookie(r, STEP_COOKIE)!;
    expect(await unseal(SECRET, "session", pending)).toBeNull();
    const page2 = await proxy(new NextRequest(`${SITE}/`, { headers: { cookie: `${SESSION_COOKIE}=${pending}` } }));
    expect(where(page2)).toBe("/login?returnTo=%2F");
  });

  it.each([[401, "invalid"], [410, "expired"], [429, "locked"], [500, "unavailable"]])("says why after a %i", async (status, error) => {
    answers(status);
    const r = await password(post("/auth/password", { login: "ann", password: "secret", returnTo: "//evil.example" }));
    expect(where(r)).toBe(`/login?returnTo=%2F%2Fevil.example&error=${error}`);
    answers(200, { email: "ann@hotel.example", session: "7.0", next: null });
    expect(where(await password(post("/auth/password", { returnTo: "//evil.example" })))).toBe("/");
  });
});

describe("the steps after the password", () => {
  it("sends the code for who gave the password, and goes on to where they were going", async () => {
    answers(200, { email: "ann@hotel.example", session: "7.0", next: null, recovery: false, two_factor: true });
    const r = await code(post("/auth/code", { code: "123456", email: "other@hotel.example" }, { [STEP_COOKIE]: await step("code", "/admin") }));
    expect(asked[0].body).toMatchObject({ email: "ann@hotel.example", session: "7.0", code: "123456", turn_off: false });
    expect(where(r)).toBe("/admin");
    expect(cookie(r, SESSION_COOKIE)).toBeTruthy();
    expect(cookie(r, STEP_COOKIE)).toBe("");
  });

  it("goes to the account after turning 2FA off with a recovery code", async () => {
    answers(200, { email: "ann@hotel.example", session: "7.1", next: null, recovery: true, two_factor: false });
    const r = await code(post("/auth/code", { code: "abcd-efgh-jkmn-pqrs", recovery: "1", lost: "on" }, { [STEP_COOKIE]: await step("code") }));
    expect(asked[0].body).toMatchObject({ turn_off: true });
    expect(where(r)).toBe("/account?notice=off");
  });

  it("stays on the form after a wrong code", async () => {
    answers(401);
    const r = await code(post("/auth/code", { code: "1", recovery: "1" }, { [STEP_COOKIE]: await step("code") }));
    expect(where(r)).toBe("/login/code?recovery=1&error=code");
    expect(cookie(r, SESSION_COOKIE)).toBeUndefined();
  });

  it("asks nothing without the password, or at another step", async () => {
    for (const cookies of [{}, { [STEP_COOKIE]: await step("password") }] as Record<string, string>[]) {
      expect(where(await code(post("/auth/code", { code: "123456" }, cookies)))).toBe("/login?error=step");
    }
    expect(where(await newPassword(post("/auth/new-password", { password: "a-new-password" }, { [STEP_COOKIE]: await step("code") })))).toBe("/login?error=step");
    expect(asked).toEqual([]);
  });

  it("takes a first password of their own", async () => {
    const cookies = { [STEP_COOKIE]: await step("password") };
    expect(where(await newPassword(post("/auth/new-password", { password: "short" }, cookies)))).toBe("/login/new-password?error=short");
    answers(400);
    expect(where(await newPassword(post("/auth/new-password", { password: "the-temporary-one" }, cookies)))).toBe("/login/new-password?error=same");
    answers(200, { email: "ann@hotel.example", session: "7.1", next: null });
    const r = await newPassword(post("/auth/new-password", { password: "a-new-password" }, cookies));
    expect(where(r)).toBe("/");
    expect(await unseal(SECRET, "session", cookie(r, SESSION_COOKIE))).toMatchObject({ v: "7.1" });
  });
});

it("a link's new password doesn't sign in, and keeps the link after a mistake", async () => {
  expect(where(await reset(post("/auth/reset", { token: "t1", password: "short" })))).toBe("/login/reset?token=t1&error=short");
  answers(200, { email: "ann@hotel.example" });
  const r = await reset(post("/auth/reset", { token: "t1", password: "a-new-password" }));
  expect(where(r)).toBe("/login?notice=password");
  expect(r.headers.getSetCookie()).toEqual([]);
  answers(410);
  expect(where(await reset(post("/auth/reset", { token: "t1", password: "a-new-password" })))).toBe("/login/reset");
});

describe("sessions", () => {
  const visit = async (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    proxy(new NextRequest(`${SITE}/`, { headers: { cookie: `${SESSION_COOKIE}=${await seal(SECRET, "session", payload, 60)}`, ...headers } }));

  it("tell the agent which one it is, whatever the browser says", async () => {
    const r = await visit({ email: "ann@hotel.example", v: "7.1" }, { "x-pms-user": "boss@hotel.example", "x-pms-session": "7.9" });
    expect(r.headers.get("x-middleware-request-x-pms-user")).toBe("ann@hotel.example");
    expect(r.headers.get("x-middleware-request-x-pms-session")).toBe("7.1");
  });

  it("from before sessions had names end", async () => {
    expect(where(await visit({ email: "ann@hotel.example" }))).toBe("/login?returnTo=%2F");
  });

  it("go on after changing the password, in a new one", async () => {
    const req = (path: string) => new Request(`${SITE}/api/account/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pms-user": "ann@hotel.example", "x-pms-session": "7.1" },
      body: "{}",
    });
    const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });
    answers(200, { email: "ann@hotel.example", session: "7.2" });
    const r = await account(req("password"), ctx("password"));
    expect(asked[0].headers).toMatchObject({ "x-pms-user": "ann@hotel.example", "x-pms-session": "7.1" });
    expect(await r.json()).toEqual({ ok: true });
    expect(await unseal(SECRET, "session", cookie(r, SESSION_COOKIE))).toMatchObject({ v: "7.2" });
    answers(403, { detail: "Wrong password." });
    expect((await account(req("password"), ctx("password"))).headers.getSetCookie()).toEqual([]);
    expect((await account(req("x"), ctx("two-factor", "..", "admin"))).status).toBe(404);
  });
});
