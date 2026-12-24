"use dom";

// A chart as the website draws it: Vega-Lite needs a web page, so this one component runs in a small
// web view (Expo's DOM components). Expressions run in Vega's interpreter, with no generated code, and
// nothing is loaded from the network: the data is in the chart.

import type { DOMProps } from "expo/dom";
import { useEffect, useRef } from "react";
import type { ChartPayload } from "@web/chat";

export default function VegaChart({
  chart,
  dark,
  onDrawn,
  onFail,
}: {
  chart: ChartPayload;
  dark: boolean;
  onDrawn: () => Promise<void>;
  onFail: () => Promise<void>;
  dom?: DOMProps;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let finalize: (() => void) | undefined;
    let gone = false;
    (async () => {
      const [{ default: embed }, vega, { expressionInterpreter }] = await Promise.all([import("vega-embed"), import("vega"), import("vega-interpreter")]);
      if (gone || !ref.current) return;
      const loader = vega.loader();
      loader.sanitize = async () => {
        throw new Error("Charts don't load anything from the network.");
      };
      const result = await embed(ref.current, chart.spec as never, {
        renderer: "svg",
        actions: false,
        ast: true,
        expr: expressionInterpreter,
        loader,
        config: (dark ? chart.config.dark : chart.config.light) as never,
        formatLocale: chart.locale.number,
        timeFormatLocale: chart.locale.time,
        tooltip: { theme: dark ? "dark" : "light" },
      });
      if (gone) return result.finalize();
      finalize = result.finalize;
      onDrawn();
    })().catch((e) => {
      console.error("chart", e);
      if (!gone) onFail();
    });
    return () => {
      gone = true;
      finalize?.();
    };
    // Its functions are new on every message from the app; the chart itself is what counts.
  }, [JSON.stringify(chart.spec), dark]);

  return (
    <>
      <style>{"html,body{margin:0;background:transparent;overflow:hidden}.vega-embed{width:100%;padding:0!important}svg{max-width:100%;display:block}"}</style>
      <div ref={ref} role="figure" aria-label={chart.title} style={{ width: "100%" }} />
    </>
  );
}
