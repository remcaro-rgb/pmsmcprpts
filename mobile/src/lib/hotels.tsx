// The hotels' key figures, and the hotel and period picked: they set what Home shows and what the next
// question is about.

import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import type { HotelOverview, Period } from "@web/home";
import { call, ServerError, SignedOut } from "./server";
import { read, write } from "./store";

type Hotels = {
  hotels: HotelOverview[] | null; // null while the first ones load
  hotel: HotelOverview | null; // the one picked
  period: Period; // the one picked; the figures shown may still be the last one's
  failed: string | null; // why there are no fresh figures
  refresh: () => Promise<void>;
  pickHotel: (code: string) => void;
  pickPeriod: (period: Period) => void;
};

const Context = createContext<Hotels | null>(null);

const HOTEL = "user:hotel";
const PERIOD = "user:period";
const figures = (period: Period) => `user:overview:${period}`;
// Back in the app after this long: fresh figures.
const STALE_MS = 5 * 60_000;

/** `on`: someone is signed in; when they leave, their figures go with them. */
export function HotelsProvider({ on, children }: { on: boolean; children: ReactNode }) {
  const [hotels, setHotels] = useState<HotelOverview[] | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("mtd");
  const [failed, setFailed] = useState<string | null>(null);
  const wanted = useRef<Period>("mtd"); // answers for another period come too late
  const loadedAt = useRef(0);

  const load = useCallback(async (forPeriod: Period) => {
    wanted.current = forPeriod;
    // The last figures seen, at once, while the new ones load.
    const last = await read<HotelOverview[]>(figures(forPeriod));
    if (last && wanted.current === forPeriod) setHotels(last);
    try {
      const fresh = (await call<{ hotels?: HotelOverview[] }>(`/api/overview?period=${forPeriod}`)).hotels ?? [];
      write(figures(forPeriod), fresh);
      if (wanted.current !== forPeriod) return;
      setHotels(fresh);
      setFailed(null);
      loadedAt.current = Date.now();
    } catch (e) {
      if (e instanceof SignedOut) return;
      if (wanted.current === forPeriod) setFailed(e instanceof ServerError ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (!on) {
      setHotels(null);
      setFailed(null);
      loadedAt.current = 0;
      return;
    }
    Promise.all([read<string>(HOTEL), read<Period>(PERIOD)]).then(([savedHotel, savedPeriod]) => {
      setCode(savedHotel);
      setPeriod(savedPeriod ?? "mtd");
      load(savedPeriod ?? "mtd");
    });
    const change = AppState.addEventListener("change", (state) => {
      if (state === "active" && loadedAt.current && Date.now() - loadedAt.current > STALE_MS) load(wanted.current);
    });
    return () => change.remove();
  }, [on, load]);

  const value = useMemo<Hotels>(
    () => ({
      hotels,
      hotel: hotels?.find((h) => h.hotel_code === code) ?? hotels?.[0] ?? null,
      period,
      failed,
      refresh: () => load(period),
      pickHotel(next) {
        setCode(next);
        write(HOTEL, next);
      },
      pickPeriod(next) {
        setPeriod(next);
        write(PERIOD, next);
        load(next);
      },
    }),
    [hotels, code, period, failed, load],
  );
  return <Context value={value}>{children}</Context>;
}

export function useHotels(): Hotels {
  const value = use(Context);
  if (!value) throw new Error("useHotels needs HotelsProvider");
  return value;
}
