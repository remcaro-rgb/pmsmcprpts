/** Syntactic-only checks for contact fields (no deliverability lookup). Empty values are valid:
 * "required" is the form's business. */
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function isValidEmail(value: string): boolean {
  const v = value.trim();
  return v === "" || (v.length <= 254 && EMAIL.test(v));
}

/** Phone in international style: optional +, 7 to 15 digits, with spaces, dots, dashes and parentheses allowed. */
export function isValidPhone(value: string): boolean {
  const v = value.trim();
  if (v === "") return true;
  if (!/^\+?[\d\s().-]+$/.test(v)) return false;
  const digits = v.replace(/\D/g, "").length;
  return digits >= 7 && digits <= 15;
}
