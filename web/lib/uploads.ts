// Files attached to a chat message. The agent service checks all of this again.

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 5;
// The same formats as agent/pms_agent/uploads.py.
export const UPLOAD_EXTENSIONS: readonly string[] = [
  ...["txt", "csv", "tsv", "pdf"],
  ...["png", "jpg", "jpeg", "jfif", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "svg", "ico", "jp2", "psd"],
  ...["doc", "docx", "docm", "dotx", "rtf", "xls", "xlsx", "xlsm", "xlsb", "xltx", "ppt", "pptx", "pptm", "pps", "ppsx", "potx"],
  ...["odt", "ott", "ods", "ots", "odp", "otp"], // LibreOffice
  ...["pages", "numbers", "key"], // Apple
];
// image/* too: phones then offer the camera and the photo library.
export const UPLOAD_ACCEPT = ["image/*", ...UPLOAD_EXTENSIONS.map((e) => `.${e}`)].join(",");

/** A file the agent keeps for the user: what /api/uploads returns and /api/chat takes by id.
 * `link`: the Google file it is a copy of. */
export type Attachment = { file_id: string; filename: string; ext: string; size: number; link?: string };

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? "" : filename.slice(dot + 1).toLowerCase();
}

/** Why a file can't be attached, before sending it: "type", "empty", "big", or null if it can. */
export function uploadProblem(file: { name: string; size: number }): "type" | "empty" | "big" | null {
  if (!UPLOAD_EXTENSIONS.includes(extensionOf(file.name))) return "type";
  if (file.size === 0) return "empty";
  return file.size > MAX_UPLOAD_BYTES ? "big" : null;
}

/** The files to attach from a paste, or none to paste its text. Cells and words copied from Excel,
 * Word and the like come with a picture of themselves ("image.png"): the text is what is wanted. */
export function pastedFiles(data: Pick<DataTransfer, "files" | "getData">): File[] {
  const files = Array.from(data.files);
  const picturesOfText = files.every((f) => f.name === "image.png") && !!data.getData("text/plain").trim();
  return picturesOfText ? [] : files;
}
