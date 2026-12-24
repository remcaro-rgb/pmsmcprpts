// Calls to the server, and the phone's sign-in with it: a short-lived access token kept in memory and
// a renewal token in the system's secure storage, traded for new ones as the access token runs out.

import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { httpErrorMessage } from "@web/chat";
import type { Locale } from "@web/i18n";
import { texts } from "./texts";

export const SERVER: string = Constants.expoConfig?.extra?.server ?? "";

export type AppConfig = {
  min_version: string;
  sign_in: "password" | "oidc" | "none";
  uploads: { max_bytes: number; max_files: number; extensions: string[] };
};

/** The server said no (`status`), or couldn't be reached (`status` 0). `message` can be shown. */
export class ServerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Whoever asked is no longer signed in. The sign-in screen says so; nothing else needs to. */
export class SignedOut extends ServerError {
  constructor(message = texts(language).signInToContinue) {
    super(401, message);
  }
}

const KEY = "goliatt.sign-in";
const KEEP: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// Renewed this long before it runs out, so a request never carries one that ends on the way.
const EARLY_MS = 60_000;

let language: Locale = "en";
let access: { token: string; until: number } | null = null;
let renewal: string | null = null;
let renewing: Promise<string> | null = null;
let visit = 0; // one more each time someone signs out: what was asked before that isn't for the next one
let open = false; // the server asks nobody to sign in
let onEnded: () => void = () => {};

export const setLanguage = (locale: Locale) => void (language = locale);
/** Called when the server no longer accepts this phone's sign-in. */
export const whenEnded = (handler: () => void) => void (onEnded = handler);
export const skipSignIn = () => void (open = true);

/** What the server asks for besides the right password: the authenticator app's code, or a password of
 * their own in place of a temporary one. `step` goes back with it. */
export type Step = { next: "code" | "password"; step: string; email: string };
type Tokens = { access_token: string; expires_in: number; refresh_token: string };

async function raw(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers: Record<string, string> = {
    "accept-language": language,
    ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
    ...(init.headers as Record<string, string> | undefined),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  // The sign-in is the token's alone: no cookies.
  return fetch(SERVER + path, { ...init, headers, credentials: "omit" });
}

async function keep(tokens: Tokens): Promise<string> {
  // The new renewal token is stored before it's used: the old one works until then.
  await SecureStore.setItemAsync(KEY, tokens.refresh_token, KEEP);
  renewal = tokens.refresh_token;
  access = { token: tokens.access_token, until: Date.now() + tokens.expires_in * 1000 - EARLY_MS };
  return tokens.access_token;
}

async function forget(): Promise<void> {
  visit++;
  access = null;
  renewal = null;
  await SecureStore.deleteItemAsync(KEY, KEEP).catch(() => {});
}

async function renew(): Promise<string> {
  const token = renewal;
  if (!token) throw new SignedOut();
  const res = await raw("/auth/device/renew", { method: "POST", body: JSON.stringify({ refresh_token: token }) });
  if (res.status === 401) {
    if (renewal === token) {
      await forget();
      onEnded();
    }
    throw new SignedOut(texts(language).app.signedOutElsewhere);
  }
  if (!res.ok) throw new ServerError(res.status, httpErrorMessage(res.status, await res.text(), texts(language)));
  const tokens = (await res.json()) as Tokens;
  if (renewal !== token) throw new SignedOut(); // meanwhile
  return keep(tokens);
}

function accessToken(): Promise<string> {
  if (access && Date.now() < access.until) return Promise.resolve(access.token);
  // One renewal at a time, whoever asks: each one replaces the token.
  renewing ??= renew().finally(() => (renewing = null));
  return renewing;
}

/** A request as the signed-in user. Fails like fetch does when there's no connection. */
export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  if (open) return raw(path, init);
  const asked = visit;
  const token = await accessToken();
  const res = await raw(path, init, token);
  if (asked !== visit) throw new SignedOut();
  if (res.status !== 401) return res;
  // Turned down before its time (the server's secret changed, say): one more try with a new one.
  if (access?.token === token) access = null;
  return raw(path, init, await accessToken());
}

async function json<T>(send: (signal: AbortSignal) => Promise<Response>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await send(controller.signal);
    const text = await res.text();
    if (!res.ok) throw new ServerError(res.status, httpErrorMessage(res.status, text, texts(language)));
    return (text ? JSON.parse(text) : null) as T;
  } catch (e) {
    throw e instanceof ServerError ? e : new ServerError(0, texts(language).app.offline);
  } finally {
    clearTimeout(timer);
  }
}

/** Calls the server and returns its JSON; throws ServerError otherwise, also when they signed out meanwhile. */
export async function call<T = unknown>(path: string, method = "GET", body?: unknown, timeoutMs = 30_000): Promise<T> {
  const asked = visit;
  const answer = await json<T>((signal) => request(path, { method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), timeoutMs);
  if (asked !== visit) throw new SignedOut();
  return answer;
}

/** Sends a file's bytes. */
export function upload<T>(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<T> {
  const headers = { "content-type": "application/octet-stream" };
  return json<T>((signal) => request(path, { method: "POST", signal, headers, body: bytes }), 120_000);
}

export const appConfig = () => json<AppConfig>((signal) => raw("/api/app-config", { signal }), 15_000);

/** Whether this phone is signed in, from its secure storage. */
export async function restore(): Promise<boolean> {
  renewal = await SecureStore.getItemAsync(KEY, KEEP).catch(() => null);
  return renewal !== null;
}

/** Signs in, or returns the step that is left. */
async function enter(path: string, fields: Record<string, string>): Promise<Step | null> {
  const answer = await json<Tokens | Step>((signal) => raw(path, { method: "POST", body: JSON.stringify(fields), signal }), 30_000);
  if ("next" in answer) return answer;
  await keep(answer);
  return null;
}

export const signIn = (login: string, password: string, device: string) => enter("/auth/device", { login, password, device });
/** `lost`: with a recovery code, the phone with the authenticator app: it turns 2FA off. */
export const sendCode = ({ step }: Step, code: string, lost: boolean) => enter("/auth/device/code", { step, code, lost: lost ? "yes" : "" });
export const choosePassword = ({ step }: Step, password: string) => enter("/auth/device/password", { step, password });

/** Signs out here at once, and on the server when it can be reached. */
export async function signOut(): Promise<void> {
  const token = renewal;
  await forget();
  if (token) raw("/auth/device/sign-out", { method: "POST", body: JSON.stringify({ refresh_token: token }) }).catch(() => {});
}
