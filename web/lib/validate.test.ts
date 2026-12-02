import { describe, expect, it } from "vitest";
import { isValidEmail, isValidPhone } from "./validate";

describe("isValidEmail", () => {
  it("accepts ordinary addresses and empty", () => {
    for (const v of ["", "a@b.co", "ana.perez+x@hotel.example.com"]) expect(isValidEmail(v)).toBe(true);
  });
  it("rejects malformed", () => {
    for (const v of ["a", "a@b", "a@@b.co", "a b@c.co", "@b.co", "a@b..co", "a@.co"]) expect(isValidEmail(v)).toBe(false);
  });
});

describe("isValidPhone", () => {
  it("accepts international formats and empty", () => {
    for (const v of ["", "+57 300 123 4567", "(305) 555-0123", "3001234567"]) expect(isValidPhone(v)).toBe(true);
  });
  it("rejects letters and bad lengths", () => {
    for (const v of ["abc", "12345", "+1234567890123456", "300-abc-4567"]) expect(isValidPhone(v)).toBe(false);
  });
});
