// What an installed app needs to know about this server before anyone signs in (public, proxy.ts).

import { authConfig } from "@/lib/auth";
import { MAX_FILES_PER_MESSAGE, MAX_UPLOAD_BYTES, UPLOAD_EXTENSIONS } from "@/lib/uploads";

export const dynamic = "force-dynamic";

// Apps older than this ask to be updated. Raise it when a change here breaks them.
const MIN_APP_VERSION = "1.0.0";

export function GET(): Response {
  return Response.json({
    min_version: MIN_APP_VERSION,
    sign_in: authConfig()?.mode ?? "none",
    uploads: { max_bytes: MAX_UPLOAD_BYTES, max_files: MAX_FILES_PER_MESSAGE, extensions: UPLOAD_EXTENSIONS },
  });
}
