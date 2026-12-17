// Files attached to a chat message. The agent service checks all of this again.

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 5;
export const UPLOAD_EXTENSIONS = ["xlsx", "xlsm", "csv", "tsv", "txt", "pdf", "docx"] as const;
export const UPLOAD_ACCEPT = UPLOAD_EXTENSIONS.map((e) => `.${e}`).join(",");

/** A file the agent keeps for the user: what /api/uploads returns and /api/chat takes by id. */
export type Attachment = { file_id: string; filename: string; ext: string; size: number };

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? "" : filename.slice(dot + 1).toLowerCase();
}

/** Why a file can't be attached, before sending it: "type", "empty", "big", or null if it can. */
export function uploadProblem(file: { name: string; size: number }): "type" | "empty" | "big" | null {
  if (!(UPLOAD_EXTENSIONS as readonly string[]).includes(extensionOf(file.name))) return "type";
  if (file.size === 0) return "empty";
  return file.size > MAX_UPLOAD_BYTES ? "big" : null;
}
