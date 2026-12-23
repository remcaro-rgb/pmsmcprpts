// How the emails are sent and look, as the agent's /api/admin/mail API has them. A design is a list of
// blocks and a few colors (agent/pms_agent/mail_design.py), which the agent turns into the email.

export type BlockType = "logo" | "title" | "text" | "content" | "button" | "divider" | "footer";
export type Align = "left" | "center" | "right";
export type Size = "small" | "medium" | "large";
export type LogoStyle = "both" | "wordmark" | "icon";
export type MailKind =
  | "daily" | "task"
  | "welcome" | "password_link" | "password_reset" | "password_changed" | "2fa_on" | "2fa_off" | "2fa_reset"; // about accounts

export type MailBlock = {
  type: BlockType;
  align: Align;
  size: Size;
  background: string; // #RRGGBB, or empty for the card's
  logo: LogoStyle;
  text: string;
};

export type MailDesign = {
  background: string;
  card: string;
  accent: string;
  font: "modern" | "classic" | "friendly";
  corners: "square" | "soft" | "round";
  blocks: MailBlock[];
};

export type MailSettings = {
  via: "resend" | "smtp" | "none";
  key_hint: string | null; // masked, e.g. re_••••••••wxyz
  key_unreadable: boolean; // saved here, but FNS_SECRET_KEY has changed since
  can_save_key: boolean; // FNS_SECRET_KEY is set
  from_name: string;
  from_address: string;
  smtp_from: string | null; // the .env's sender, when it has an SMTP server
  design: MailDesign;
  default_design: MailDesign;
  // After saving: whether Resend can send from the address.
  domain?: "verified" | "unverified" | "testing" | "unknown";
};

export const MAX_BLOCKS = 16;
export const MAX_BLOCK_TEXT = 600;
const TYPES: BlockType[] = ["text", "divider", "title", "button", "logo", "content", "footer"];
const ONCE: BlockType[] = ["title", "content", "button", "footer"];
const REQUIRED: BlockType[] = ["logo", "content", "footer"];

export const newBlock = (type: BlockType): MailBlock => ({
  type, align: "left", size: "medium", background: "", logo: "both", text: "",
});

const count = (design: MailDesign, type: BlockType) => design.blocks.filter((b) => b.type === type).length;

/** The kinds of block that can still be added. */
export function addable(design: MailDesign): BlockType[] {
  if (design.blocks.length >= MAX_BLOCKS) return [];
  return TYPES.filter((type) => !(ONCE.includes(type) && count(design, type)));
}

/** Every email keeps a logo, what it has to say and why it was sent. */
export function removable(design: MailDesign, at: number): boolean {
  const { type } = design.blocks[at];
  return !(REQUIRED.includes(type) && count(design, type) === 1);
}

/** Adds a block, above the footer when that comes last. Returns the design and where the block is. */
export function addBlock(design: MailDesign, type: BlockType): [MailDesign, number] {
  const end = design.blocks.length;
  const at = design.blocks[end - 1]?.type === "footer" ? end - 1 : end;
  return [{ ...design, blocks: design.blocks.toSpliced(at, 0, newBlock(type)) }, at];
}

export function moveBlock(design: MailDesign, from: number, to: number): MailDesign {
  if (to < 0 || to >= design.blocks.length) return design;
  return { ...design, blocks: design.blocks.toSpliced(from, 1).toSpliced(to, 0, design.blocks[from]) };
}

/** The design to send: without the texts nobody has written yet, which the agent refuses. */
export function cleaned(design: MailDesign): MailDesign {
  return { ...design, blocks: design.blocks.filter((b) => b.type !== "text" || b.text.trim()) };
}

export function sameDesign(a: MailDesign, b: MailDesign): boolean {
  const key = (d: MailDesign) =>
    JSON.stringify([
      ...[d.background, d.card, d.accent].map((c) => c.toUpperCase()), d.font, d.corners,
      ...d.blocks.map((x) => [x.type, x.align, x.size, x.background.toUpperCase(), x.logo, x.text]),
    ]);
  return key(cleaned(a)) === key(cleaned(b));
}

/** "0468bf", "#0468bf" or "#06b" → "#0468BF"; null when it isn't a color. */
export function parseColor(text: string): string | null {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(text.trim());
  if (!m) return null;
  return `#${m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1]}`.toUpperCase();
}
