import { describe, expect, it } from "vitest";
import { messagesFromSaved } from "./chat";
import { MAX_UPLOAD_BYTES, UPLOAD_ACCEPT, extensionOf, pastedFiles, uploadProblem } from "./uploads";

describe("uploads", () => {
  it("reads the extension", () => {
    expect(extensionOf("Plantilla Mensual.XLSX")).toBe("xlsx");
    expect(extensionOf("README")).toBe("");
  });

  it("refuses what the agent would refuse", () => {
    expect(uploadProblem({ name: "a.xlsx", size: 10 })).toBeNull();
    expect(uploadProblem({ name: "a.pdf", size: MAX_UPLOAD_BYTES })).toBeNull();
    for (const name of ["photo.HEIC", "scan.webp", "budget.ods", "budget.numbers", "notes.pages", "old.doc", "deck.key"]) {
      expect(uploadProblem({ name, size: 10 })).toBeNull();
    }
    expect(uploadProblem({ name: "a.exe", size: 10 })).toBe("type");
    expect(uploadProblem({ name: "a.csv", size: 0 })).toBe("empty");
    expect(uploadProblem({ name: "a.csv", size: MAX_UPLOAD_BYTES + 1 })).toBe("big");
  });

  it("offers the camera and photo library on phones", () => {
    expect(UPLOAD_ACCEPT.split(",")).toEqual(expect.arrayContaining(["image/*", ".heic", ".xls", ".numbers", ".odt"]));
  });

  it("attaches pasted files, but not the picture that comes with copied cells", () => {
    const paste = (text: string, ...names: string[]) =>
      pastedFiles({ files: names.map((name) => new File(["x"], name)) as unknown as FileList, getData: () => text }).map((f) => f.name);
    expect(paste("", "image.png")).toEqual(["image.png"]); // a screenshot
    expect(paste("Lisbon\t81%", "image.png")).toEqual([]);
    expect(paste("budget.xlsx", "budget.xlsx")).toEqual(["budget.xlsx"]);
    expect(paste("hello")).toEqual([]);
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
