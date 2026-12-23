"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import { AbstractAgent, CopilotKitProvider } from "@copilotkit/react-core/v2";
import { GenerativeUISurface, useGenerativeUIRuntime } from "@copilotkit/react-core/v2/generative-ui";
import { STANDARD_CSS, STANDARD_STYLE_ID } from "@copilotkit/shared/generative-ui";
import { theme, ui } from "@/app/genui";
import type { SurfaceContent } from "@/lib/chat";
import { useI18n } from "./I18n";

const TARGET = "answer";
const AGENT = "default";
type Ingested = Parameters<NonNullable<ReturnType<typeof useGenerativeUIRuntime>>["manager"]["ingest"]>[2];

// CopilotKit adds this stylesheet once, unless it's there, outside any cascade layer: its resets would
// win over the Tailwind classes of the app's own components. In a layer below those they don't.
if (typeof document !== "undefined" && !document.getElementById(STANDARD_STYLE_ID)) {
  const style = document.createElement("style");
  style.id = STANDARD_STYLE_ID;
  // Its menus lose their left padding with Tailwind's base styles.
  style.textContent = `@layer components {\n${STANDARD_CSS}\nselect[data-a2ui-input] { padding-left: 18px; }\n}`;
  document.head.appendChild(style);
}

/** Stands where CopilotKit expects the agent that a click goes to: hands the click's message to the
 * chat, which sends it to the assistant like a typed one. */
class ClickAgent extends AbstractAgent {
  constructor(threadId: string, private readonly ask: (text: string) => void) {
    super({ agentId: AGENT, threadId });
  }
  run(): never {
    throw new Error("The chat runs the assistant, not this agent.");
  }
  override async runAgent() {
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "user" && typeof last.content === "string") this.ask(last.content);
    return { result: undefined, newMessages: [] };
  }
}

function Surface({ content }: { content: SurfaceContent }) {
  const runtime = useGenerativeUIRuntime();
  useLayoutEffect(() => {
    runtime?.manager.setActiveThread(content.surfaceId);
    // The agent service has checked the operations against the catalog; the manager checks them again.
    runtime?.manager.ingest(content.surfaceId, AGENT, { ...content, target: TARGET } as Ingested);
  }, [runtime, content]);
  return <GenerativeUISurface id={TARGET} autoScroll={false} />;
}

/** An interface the assistant drew in its answer (A2UI), with the components of app/genui.tsx. Each
 * has a provider of its own, so interfaces of different answers never mix. */
export default function GeneratedSurface({ content, onAsk }: { content: SurfaceContent; onAsk: (text: string) => void }) {
  const { t } = useI18n();
  const ask = useRef(onAsk);
  ask.current = onAsk;
  const agents = useMemo(() => ({ [AGENT]: new ClickAgent(content.surfaceId, (text) => ask.current(text)) }), [content.surfaceId]);
  return (
    <CopilotKitProvider
      // "Unsafe" is about agents that would need an API key in the browser. This one makes no requests.
      agents__unsafe_dev_only={agents}
      generativeUI={{
        ui,
        theme,
        errorBoundary: {
          fallback: () => <p className="text-sm text-stone-500">{t.interfacePartFailed}</p>,
          onError: (e) => console.error(`interface: ${e.kind} ${e.componentId ?? ""}`, e.error),
        },
      }}
      enableInspector={false}
    >
      <Surface content={content} />
    </CopilotKitProvider>
  );
}
