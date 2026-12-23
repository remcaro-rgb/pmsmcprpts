"""Files people attach to a chat message (Excel, CSV, PDF, Word, text).

They are saved under `uploads/` in the artifacts directory, which the MCP server shares: its
read_uploaded_file and fill_spreadsheet tools read them there. Each file belongs to the user who
attached it and is kept for 24 hours.
"""

import json
import re
import secrets
import time
import unicodedata
import zipfile
from io import BytesIO
from pathlib import Path
from typing import Any

FILE_ID = re.compile(r"^[0-9a-f]{32}$")
TTL_SECONDS = 24 * 3600
MAX_BYTES = 10 * 1024 * 1024
MAX_FILES_PER_MESSAGE = 5
MAX_STORED_PER_USER = 50
EXTENSIONS = ("xlsx", "xlsm", "csv", "tsv", "txt", "pdf", "docx")


class UploadError(ValueError):
    """`code` picks the message shown to the user (prompts.MESSAGES)."""

    def __init__(self, code: str, status: int = 400):
        super().__init__(code)
        self.code, self.status = code, status


def clean_filename(name: str) -> tuple[str, str]:
    """A safe display name and its lower-case extension ("" if none)."""
    name = unicodedata.normalize("NFC", name).replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r"[\x00-\x1f\x7f<>:\"|?*\[\]]+", "", name).strip(" .")[:120] or "file"
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return name, ext


def _looks_right(ext: str, data: bytes) -> bool:
    """The content matches the extension, so a renamed file is refused here, not in a tool."""
    if ext in ("xlsx", "xlsm", "docx"):
        try:
            names = zipfile.ZipFile(BytesIO(data)).namelist()
        except zipfile.BadZipFile:
            return False
        return any(n.startswith("word/" if ext == "docx" else "xl/") for n in names)
    if ext == "pdf":
        return b"%PDF-" in data[:1024]
    return b"\x00" not in data[:8192]  # text


class UploadStore:
    def __init__(self, artifacts_dir: str | Path):
        self.dir = Path(artifacts_dir) / "uploads"

    def save(self, owner: str | None, filename: str, data: bytes) -> dict[str, Any]:
        name, ext = clean_filename(filename)
        if ext not in EXTENSIONS:
            raise UploadError("upload_type", 415)
        if not data:
            raise UploadError("upload_empty")
        if len(data) > MAX_BYTES:
            raise UploadError("upload_too_big", 413)
        if not _looks_right(ext, data):
            raise UploadError("upload_damaged")
        self.dir.mkdir(parents=True, exist_ok=True)
        self._expire(owner or "")
        meta = {"file_id": secrets.token_hex(16), "filename": name, "ext": ext, "size": len(data),
                "owner": owner or "", "created": time.time()}
        (self.dir / meta["file_id"]).write_bytes(data)
        (self.dir / f"{meta['file_id']}.json").write_text(json.dumps(meta))
        return self.public(meta)

    def get(self, file_id: str, owner: str | None) -> dict[str, Any] | None:
        """One of this user's files, or None (unknown, expired or someone else's)."""
        if not FILE_ID.match(file_id):
            return None
        try:
            meta = json.loads((self.dir / f"{file_id}.json").read_text())
        except (OSError, ValueError):
            return None
        if meta.get("owner", "") != (owner or "") or meta.get("created", 0) < time.time() - TTL_SECONDS:
            return None
        return self.public(meta) if (self.dir / file_id).is_file() else None

    def read(self, file_id: str, owner: str | None) -> tuple[str, bytes] | None:
        """The name and content of one of this user's files, or None as in `get`."""
        meta = self.get(file_id, owner)
        return (meta["filename"], (self.dir / file_id).read_bytes()) if meta else None

    @staticmethod
    def public(meta: dict[str, Any]) -> dict[str, Any]:
        return {k: meta[k] for k in ("file_id", "filename", "ext", "size")}

    def _expire(self, owner: str) -> None:
        """Drops files past 24 hours, and this user's oldest ones beyond the per-user limit."""
        cutoff, mine = time.time() - TTL_SECONDS, []
        for path in self.dir.glob("*.json"):
            try:
                meta = json.loads(path.read_text())
                if meta["created"] < cutoff:
                    self._remove(path.stem)
                elif meta.get("owner", "") == owner:
                    mine.append((meta["created"], path.stem))
            except (OSError, ValueError, KeyError):
                continue
        for _, file_id in sorted(mine)[: max(0, len(mine) - MAX_STORED_PER_USER + 1)]:
            self._remove(file_id)

    def _remove(self, file_id: str) -> None:
        (self.dir / file_id).unlink(missing_ok=True)
        (self.dir / f"{file_id}.json").unlink(missing_ok=True)


def size_label(size: int) -> str:
    return f"{size / 1024 / 1024:.1f} MB" if size >= 1024 * 1024 else f"{max(1, round(size / 1024))} KB"


def attachment_note(files: list[dict[str, Any]]) -> str:
    """What the model is told about a message's attachments, after the user's text. The file name
    is the user's; it is quoted as data."""
    lines = [f"- {json.dumps(f['filename'], ensure_ascii=False)} (file_id {f['file_id']}, {f['ext']}, "
             f"{size_label(f['size'])})" for f in files]
    return "\n\n<attached_files>\n" + "\n".join(lines) + "\n</attached_files>"
