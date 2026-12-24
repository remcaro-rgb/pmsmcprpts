// The phone's sign-in: one renewal at a time, a new one when the server turns an access token down, and
// signing out only when the renewal itself is refused.

import * as SecureStore from "expo-secure-store";
import * as server from "./server";

jest.mock("expo-secure-store", () => {
  const kept = new Map<string, string>();
  return {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
    getItemAsync: async (key: string) => kept.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void kept.set(key, value),
    deleteItemAsync: async (key: string) => void kept.delete(key),
  };
});

type Sent = { path: string; token: string | null; body: string | null };
let sent: Sent[] = [];
let answer: (sent: Sent) => { status?: number; body?: unknown } | Error;
let issued = 0;

const tokens = (expires_in = 900) => {
  issued++;
  return { access_token: `access-${issued}`, refresh_token: `renewal-${issued}`, expires_in };
};
const stored = () => SecureStore.getItemAsync("goliatt.sign-in");

beforeEach(() => {
  sent = [];
  issued = 0;
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit = {}) => {
    const headers = init.headers as Record<string, string>;
    const one = { path: url.replace(server.SERVER, ""), token: headers.authorization?.replace("Bearer ", "") ?? null, body: init.body as string | null };
    sent.push(one);
    const reply = answer(one);
    if (reply instanceof Error) throw reply;
    const { status = 200, body = {} } = reply;
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  answer = () => ({ status: 204 });
  return server.signOut();
});

async function signedIn(expires_in?: number) {
  answer = ({ path }) => (path === "/auth/device" ? { body: tokens(expires_in) } : { body: { ok: true } });
  await server.signIn("ana@hotel.example", "secret", "iPhone");
}

test("keeps the renewal token in the secure storage and sends the access token", async () => {
  await signedIn();
  expect(await stored()).toBe("renewal-1");
  await server.call("/api/me");
  expect(sent.at(-1)).toMatchObject({ path: "/api/me", token: "access-1" });
});

test("isn't signed in until the last step of the sign-in", async () => {
  const code = { next: "code", step: "sealed-1", email: "ana@hotel.example" } as const;
  answer = () => ({ body: code });
  expect(await server.signIn("ana@hotel.example", "secret", "iPhone")).toEqual(code);
  expect(await stored()).toBeNull();
  answer = () => ({ body: { ...code, next: "password", step: "sealed-2" } });
  const left = await server.sendCode(code, "123456", false);
  expect(sent.at(-1)).toMatchObject({ path: "/auth/device/code", body: JSON.stringify({ step: "sealed-1", code: "123456", lost: "" }) });
  answer = () => ({ body: tokens() });
  expect(await server.choosePassword(left!, "one-of-my-own")).toBeNull();
  expect(await stored()).toBe("renewal-1");
});

test("renews once for requests made together", async () => {
  await signedIn(1); // runs out at once
  answer = ({ path }) => (path === "/auth/device/renew" ? { body: tokens() } : { body: {} });
  await Promise.all([server.call("/api/me"), server.call("/api/reports"), server.call("/api/prefs")]);
  expect(sent.filter((s) => s.path === "/auth/device/renew")).toHaveLength(1);
  expect(sent.filter((s) => s.path.startsWith("/api/")).map((s) => s.token)).toEqual(["access-2", "access-2", "access-2"]);
  expect(await stored()).toBe("renewal-2");
});

test("tries again with a new token when the server turns one down", async () => {
  await signedIn();
  answer = ({ path, token }) =>
    path === "/auth/device/renew" ? { body: tokens() } : token === "access-1" ? { status: 401 } : { body: { name: "Ana" } };
  expect(await server.call("/api/me")).toEqual({ name: "Ana" });
});

test("a refused renewal signs this phone out", async () => {
  const ended = jest.fn();
  server.whenEnded(ended);
  await signedIn(1);
  answer = () => ({ status: 401 });
  await expect(server.call("/api/me")).rejects.toMatchObject({ status: 401 });
  expect(ended).toHaveBeenCalledTimes(1);
  expect(await stored()).toBeNull();
});

test("what one person asked for doesn't reach the next one on this phone", async () => {
  await signedIn();
  const reports = server.call("/api/reports"); // on its way while they sign out and someone else signs in
  await server.signOut();
  await signedIn();
  await expect(reports).rejects.toBeInstanceOf(server.SignedOut);
  expect(await server.call("/api/reports")).toEqual({ ok: true });
});

test("without a connection the sign-in stays", async () => {
  const ended = jest.fn();
  server.whenEnded(ended);
  await signedIn(1);
  answer = () => new TypeError("Network request failed");
  await expect(server.call("/api/me")).rejects.toMatchObject({ status: 0, message: "No connection. Check your internet and try again." });
  expect(ended).not.toHaveBeenCalled();
  expect(await stored()).toBe("renewal-1");
});

test("shows the server's own explanation, in the language in use", async () => {
  await signedIn();
  server.setLanguage("es");
  answer = () => ({ status: 400, body: { detail: "Ya tienes 50 reportes." } });
  await expect(server.call("/api/reports", "POST", {})).rejects.toMatchObject({ message: "Ya tienes 50 reportes." });
  server.setLanguage("en");
});
