import { describe, expect, it } from "vitest";
import { MAX_BLOCKS, addBlock, addable, cleaned, moveBlock, newBlock, parseColor, removable, sameDesign, type MailDesign } from "./mail";

const design: MailDesign = {
  background: "#ECEAE7", card: "#FFFFFF", accent: "#0468BF", font: "modern", corners: "round",
  blocks: [newBlock("logo"), newBlock("title"), newBlock("content"), newBlock("footer")],
};
const types = (d: MailDesign) => d.blocks.map((b) => b.type);

describe("the blocks of an email", () => {
  it("adds above the footer, and once what goes once", () => {
    expect(addable(design)).toEqual(["text", "divider", "button", "logo"]);
    const [added, at] = addBlock(design, "button");
    expect(types(added)).toEqual(["logo", "title", "content", "button", "footer"]);
    expect(at).toBe(3);
    expect(addable(added)).not.toContain("button");
    expect(addable({ ...design, blocks: Array(MAX_BLOCKS).fill(newBlock("divider")) })).toEqual([]);
  });

  it("adds at the end when the footer isn't last", () => {
    const [added, at] = addBlock(moveBlock(design, 3, 0), "text");
    expect(types(added)).toEqual(["footer", "logo", "title", "content", "text"]);
    expect(at).toBe(4);
  });

  it("keeps a logo, the content and the footer", () => {
    expect(design.blocks.map((_, i) => removable(design, i))).toEqual([false, true, false, false]);
    expect(removable(addBlock(design, "logo")[0], 0)).toBe(true); // there's another one
  });

  it("moves, within the list", () => {
    expect(types(moveBlock(design, 0, 2))).toEqual(["title", "content", "logo", "footer"]);
    expect(moveBlock(design, 0, -1)).toBe(design);
    expect(moveBlock(design, 3, 4)).toBe(design);
  });
});

describe("designs", () => {
  it("leaves out texts not written yet", () => {
    const [added] = addBlock(design, "text");
    expect(cleaned(added)).toEqual(design);
    expect(sameDesign(added, design)).toBe(true);
  });

  it("compares colors whatever their case", () => {
    expect(sameDesign({ ...design, accent: "#0468bf" }, design)).toBe(true);
    expect(sameDesign({ ...design, accent: "#0468BE" }, design)).toBe(false);
    expect(sameDesign(moveBlock(design, 0, 1), design)).toBe(false);
  });

  it("reads colors as people paste them", () => {
    expect(parseColor(" 0468bf ")).toBe("#0468BF");
    expect(parseColor("#06b")).toBe("#0066BB");
    expect(parseColor("blue")).toBeNull();
    expect(parseColor("#12345")).toBeNull();
  });
});
