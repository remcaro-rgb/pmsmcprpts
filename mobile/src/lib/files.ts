// The files the assistant makes: fetched as the signed-in user, then opened in the phone's own viewer
// or handed to its share sheet.

import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { fileUrl, type FileInfo } from "@web/chat";
import { request, ServerError } from "./server";

const folder = () => new Directory(Paths.cache, "files");

/** A copy of the file on this phone, under its own name. */
async function fetched(file: FileInfo): Promise<File> {
  const place = new Directory(folder(), file.file_id);
  const copy = new File(place, file.filename.replace(/[/\\:]/g, "-"));
  if (copy.exists && copy.size) return copy;
  const res = await request(fileUrl(file));
  if (!res.ok) throw new ServerError(res.status, await res.text());
  const bytes = new Uint8Array(await res.arrayBuffer());
  place.create({ intermediates: true, idempotent: true });
  await copy.write(bytes);
  return copy;
}

export async function shareFile(file: FileInfo): Promise<void> {
  const copy = await fetched(file);
  await Sharing.shareAsync(copy.uri, { mimeType: file.mime, dialogTitle: file.filename });
}

/** Shows the file, or offers to share it when the phone has nothing that opens it. */
export async function openFile(file: FileInfo): Promise<void> {
  const copy = await fetched(file);
  const options = { mimeType: file.mime };
  if (await File.canPreview(copy, options)) await File.preview(copy, { ...options, title: file.filename });
  else await shareFile(file);
}

export function eraseFiles(): void {
  try {
    if (folder().exists) folder().delete();
  } catch {}
}
