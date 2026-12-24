// The files picked for the next question: from the phone's files, its photos or camera, or a Google
// link. Each one goes to the server as soon as it's picked.

import { randomUUID } from "expo-crypto";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { useState } from "react";
import { extensionOf, MAX_FILES_PER_MESSAGE, MAX_UPLOAD_BYTES, UPLOAD_EXTENSIONS, uploadProblem, type Attachment } from "@web/uploads";
import { call, ServerError, upload } from "./server";
import { useSession } from "./session";
import { useTexts } from "./settings";

/** On its way to the server, or kept there (`file`). */
export type Pending = { key: string; name: string; size: number; file?: Attachment };

type Picked = { uri: string; name: string; size: number };

/** A name with an ending the server knows: photos come without one, or with none at all. */
export function pictureName(asset: { fileName?: string | null; uri: string; mimeType?: string }): string {
  const name = asset.fileName || asset.uri.split("/").pop() || "photo";
  if (UPLOAD_EXTENSIONS.includes(extensionOf(name))) return name;
  return `${name.replace(/\.[^.]*$/, "")}.${asset.mimeType?.split("/")[1] ?? "jpg"}`;
}

export function useAttachments(onProblem: (text: string) => void) {
  const t = useTexts();
  // The server says what it takes now; this version's own list until it's been reached.
  const limits = useSession().config?.uploads ?? { max_bytes: MAX_UPLOAD_BYTES, max_files: MAX_FILES_PER_MESSAGE, extensions: UPLOAD_EXTENSIONS };
  const [pending, setPending] = useState<Pending[]>([]);
  const drop = (key: string) => setPending((all) => all.filter((f) => f.key !== key));

  function problem(file: Picked): string | null {
    if (!limits.extensions.includes(extensionOf(file.name))) return t.uploadType;
    if (uploadProblem({ name: "a.txt", size: file.size }) === "empty") return t.uploadEmpty;
    return file.size > limits.max_bytes ? t.uploadTooBig : null;
  }

  function add(files: Picked[]) {
    const room = Math.max(0, limits.max_files - pending.length);
    if (files.length > room) onProblem(t.uploadTooMany(limits.max_files));
    for (const file of files.slice(0, room)) {
      const why = problem(file);
      if (why) {
        onProblem(why);
        continue;
      }
      const key = randomUUID();
      setPending((all) => [...all, { key, name: file.name, size: file.size }]);
      new File(file.uri)
        .bytes()
        .then((bytes) => upload<Attachment>(`/api/uploads?filename=${encodeURIComponent(file.name)}`, bytes))
        .then((saved) => setPending((all) => all.map((f) => (f.key === key ? { ...f, file: saved } : f))))
        .catch((e) => {
          drop(key);
          onProblem(e instanceof ServerError ? e.message : t.uploadFailed);
        });
    }
  }

  async function pickFiles() {
    const picked = await File.pickFileAsync({ multipleFiles: true });
    if (!picked.canceled) add(picked.result.map((f) => ({ uri: f.uri, name: f.name, size: f.size })));
  }

  async function pickPhotos(from: "camera" | "library") {
    if (from === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted) return onProblem(t.app.cameraDenied);
    // Compressed: a phone's photo at full size can be over the limit.
    const options: ImagePicker.ImagePickerOptions = { mediaTypes: ["images"], quality: 0.8 };
    const picked = await (from === "camera"
      ? ImagePicker.launchCameraAsync(options)
      : ImagePicker.launchImageLibraryAsync({ ...options, allowsMultipleSelection: true, selectionLimit: limits.max_files }));
    if (picked.canceled) return;
    add(picked.assets.map((a) => ({ uri: a.uri, name: pictureName(a), size: a.fileSize ?? new File(a.uri).size })));
  }

  /** Attaches a copy of a Google file, from its link. */
  async function addGoogle(url: string) {
    if (pending.length >= limits.max_files) return onProblem(t.uploadTooMany(limits.max_files));
    const key = randomUUID();
    setPending((all) => [...all, { key, name: t.googleCopy, size: 0 }]);
    try {
      const file = await call<Attachment>("/api/uploads/google", "POST", { url }, 60_000);
      setPending((all) => all.map((f) => (f.key === key ? { key, name: file.filename, size: file.size, file } : f)));
    } catch (e) {
      drop(key);
      onProblem(e instanceof ServerError ? e.message : t.uploadFailed);
    }
  }

  return { pending, drop, clear: () => setPending([]), pickFiles, pickPhotos, addGoogle };
}
