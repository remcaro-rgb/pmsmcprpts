// Who is signed in on this phone.

import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { eraseFiles } from "./files";
import * as server from "./server";
import { eraseUser, read, write } from "./store";

export type Me = { email: string | null; name: string | null; is_admin: boolean };

type Session = {
  /** null: nobody. */
  me: Me | null;
  config: server.AppConfig | null; // null until the server has been reached
  outdated: boolean; // the server no longer takes this version
  agreed: boolean; // they've read where their questions go
  ended: boolean; // the server ended the last sign-in
  /** Waits for a call that signs in; returns the step that is left, or null once they're in. */
  signIn: (call: Promise<server.Step | null>) => Promise<server.Step | null>;
  signOut: () => Promise<void>;
  agree: () => void;
};

const Context = createContext<Session | null>(null);

const ME = "user:me";
const agreedKey = (me: Me) => `agreed:${me.email ?? ""}`; // kept when they sign out

/** 1.2.10 is newer than 1.2.9. */
export function olderThan(version: string, minimum: string): boolean {
  const [a, b] = [version, minimum].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [ended, setEnded] = useState(false);
  const [config, setConfig] = useState<server.AppConfig | null>(null);
  const configRef = useRef<server.AppConfig | null>(null);

  const enter = useCallback(async (who: Me) => {
    setAgreed((await read<boolean>(agreedKey(who))) === true);
    setMe(who);
  }, []);

  const loadConfig = useCallback(async () => {
    if (configRef.current) return configRef.current;
    const loaded = await server.appConfig();
    configRef.current = loaded;
    setConfig(loaded);
    if (loaded.sign_in === "none") server.skipSignIn();
    return loaded;
  }, []);

  const signOut = useCallback(async () => {
    await server.signOut();
    setMe(null);
    await eraseUser();
    eraseFiles();
  }, []);

  useEffect(() => {
    server.whenEnded(() => {
      setEnded(true);
      signOut();
    });
    (async () => {
      // iOS keeps the secure storage of an app that was deleted: a new install starts signed out.
      if (!(await read<boolean>("installed"))) {
        await server.restore();
        await server.signOut();
        write("installed", true);
      }
      if (await server.restore()) {
        const last = await read<Me>(ME);
        const fresh = async () => {
          const who = await server.call<Me>("/api/me");
          write(ME, who);
          return who;
        };
        // Known from last time: in at once, also with no connection.
        if (last) {
          await enter(last);
          fresh().then(setMe, () => {});
        } else await fresh().then(enter, () => {});
        loadConfig().catch(() => {});
      } else {
        const loaded = await loadConfig().catch(() => null);
        if (loaded?.sign_in === "none") await enter({ email: null, name: null, is_admin: true });
      }
      setReady(true);
    })();
    const change = AppState.addEventListener("change", (state) => {
      if (state === "active") loadConfig().catch(() => {});
    });
    return () => change.remove();
  }, [enter, loadConfig, signOut]);

  const value = useMemo<Session>(
    () => ({
      me,
      config,
      outdated: !!config && olderThan(Constants.expoConfig?.version ?? "1.0.0", config.min_version),
      agreed,
      ended,
      async signIn(call) {
        const left = await call;
        if (left) return left;
        const who = await server.call<Me>("/api/me");
        write(ME, who);
        setEnded(false);
        await enter(who);
        loadConfig().catch(() => {});
        return null;
      },
      signOut,
      agree() {
        if (me) AsyncStorage.setItem(agreedKey(me), "true").catch(() => {});
        setAgreed(true);
      },
    }),
    [me, config, agreed, ended, enter, loadConfig, signOut],
  );
  if (!ready) return null; // the splash screen is still up
  return <Context value={value}>{children}</Context>;
}

export function useSession(): Session {
  const value = use(Context);
  if (!value) throw new Error("useSession needs SessionProvider");
  return value;
}
