import { describe, expect, it } from "vitest";
import { modelName } from "./ai";

describe("modelName", () => {
  it("names Claude models as people know them", () => {
    expect(modelName("claude-opus-5-6")).toBe("Opus 5.6");
    expect(modelName("claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelName("claude-sonnet-5")).toBe("Sonnet 5");
  });

  it("leaves other IDs alone", () => {
    expect(modelName("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5-20251001");
    expect(modelName("my-gateway/model")).toBe("my-gateway/model");
  });
});
