import { describe, expect, it } from "vitest";
import { messagesFromSaved } from "./chat";
import { MAX_UPLOAD_BYTES, extensionOf, uploadProblem } from "./uploads";

describe("uploads", () => {
  it("reads the extension", () => {
    expect(extensionOf("Plantilla Mensual.XLSX")).toBe("xlsx");
    expect(extensionOf("README")).toBe("");
  });

  it("refuses what the agent would refuse", () => {
    expect(uploadProblem({ name: "a.xlsx", size: 10 })).toBeNull();
    expect(uploadProblem({ name: "a.pdf", size: MAX_UPLOAD_BYTES })).toBeNull();
    expect(uploadProblem({ name: "a.exe", size: 10 })).toBe("type");
    expect(uploadProblem({ name: "a.csv", size: 0 })).toBe("empty");
    expect(uploadProblem({ name: "a.csv", size: MAX_UPLOAD_BYTES + 1 })).toBe("big");
  });

  it("shows a saved turn's attachments on the user's message", () => {
    const file = { file_id: "a".repeat(32), filename: "t.xlsx", ext: "xlsx", size: 2048 };
    const [user, answer] = messagesFromSaved({
      id: "c1", title: "t", updated: 0,
      turns: [{ user: "Like this", events: [
        { event: "files", data: { files: [file] } },
        { event: "text", data: { text: "Done." } },
        { event: "done", data: {} },
      ] }],
    });
    expect(user).toMatchObject({ role: "user", text: "Like this", files: [file] });
    expect(answer).toMatchObject({ role: "assistant", status: "done", parts: [{ kind: "text", text: "Done." }] });
  });
});
