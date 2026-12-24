// An answer that ended while the phone was asleep: past the time the server lets it be followed, the
// saved conversation has it, and the question isn't asked a second time.

import { act } from "react";
import { createRoot } from "test-renderer";
import { call, request, ServerError } from "./server";
import { useChat } from "./useChat";

jest.mock("expo-crypto", () => ({ randomUUID: () => jest.requireActual("node:crypto").randomUUID() }));
jest.mock("./settings", () => {
  const t = jest.requireActual("./texts").texts("en");
  return { useTexts: () => t, useSettings: () => ({ t, locale: "en" }) };
});
jest.mock("./server", () => ({ ...jest.requireActual("./server"), call: jest.fn(), request: jest.fn() }));

const event = (id: number, name: string, data: unknown) => `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const saved = (...turns: string[]) => ({
  id: "conv-1",
  title: "Occupancy",
  updated: 0,
  turns: turns.map((text) => ({ user: "How full are we?", events: [{ event: "text", data: { text } }, { event: "done", data: {} }] })),
});

let chat: ReturnType<typeof useChat>;
function Screen() {
  chat = useChat(null);
  return null;
}
const words = () => {
  const last = chat.messages.at(-1);
  return last?.role === "assistant" ? last.parts.map((p) => (p.kind === "text" ? p.text : "")).join("") : null;
};
const asked = () => (request as jest.Mock).mock.calls.filter(([, init]) => init.method === "POST").length;
const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 700)))); // it waits half a second to connect again

beforeEach(async () => {
  // The connection is lost after the first words, and by the next one the server has forgotten the answer.
  (request as jest.Mock).mockReset().mockImplementation(async (_, { method }) =>
    method === "POST"
      ? new Response(event(1, "conversation", { id: "conv-1" }) + event(2, "text", { text: "We are" }))
      : new Response("{}", { status: 404 }),
  );
  (call as jest.Mock).mockReset();
  await act(async () => createRoot().render(<Screen />));
});
const ask = async () => {
  await act(async () => chat.ask("How full are we?", { hotel: "LIS", period: "mtd" }));
  await settled();
};

test("shows the saved answer", async () => {
  (call as jest.Mock).mockResolvedValue(saved("We are 86% full."));
  await ask();
  expect(call).toHaveBeenCalledWith("/api/conversations/conv-1");
  expect(chat.messages.at(-1)).toMatchObject({ status: "done", turn: 0 });
  expect(words()).toBe("We are 86% full.");
  expect(chat.busy).toBe(false);
  expect(asked()).toBe(1);
});

test("says so when it wasn't saved, and asks again only when told to", async () => {
  (call as jest.Mock).mockRejectedValue(new ServerError(404, "Conversation not found."));
  await ask();
  expect(chat.messages.at(-1)).toMatchObject({ status: "error", error: "The connection closed before the answer finished." });
  expect(asked()).toBe(1);
  await act(async () => chat.retry({ hotel: "LIS", period: "mtd" }));
  expect(asked()).toBe(2);
  await settled();
});

test("without a connection, trying again looks for the same answer", async () => {
  (call as jest.Mock).mockRejectedValueOnce(new ServerError(0, "No connection.")).mockResolvedValue(saved("We are 86% full."));
  await ask();
  expect(chat.messages.at(-1)).toMatchObject({ status: "error", error: "No connection." });
  await act(async () => chat.retry({ hotel: "LIS", period: "mtd" }));
  expect(words()).toBe("We are 86% full.");
  expect(asked()).toBe(1);
});
