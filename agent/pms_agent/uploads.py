"""Files people attach to a chat message: pictures, spreadsheets, documents and presentations
(Microsoft Office, LibreOffice, Apple iWork), PDF, CSV and text, and copies of the Google files whose
links they paste (google_files.py).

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
MAX_UNZIPPED = 300 * 1024 * 1024  # office files are zips: one made to fill the memory is refused
MAX_FILES_PER_MESSAGE = 5
MAX_STORED_PER_USER = 50
# The same formats as web/lib/uploads.ts and mcp_server/pms_mcp/uploads.py.
TEXT = ("txt", "csv", "tsv")
IMAGES = ("png", "jpg", "jpeg", "jfif", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "svg", "ico",
          "jp2", "psd")
OLD_OFFICE = ("doc", "xls", "ppt", "pps")
RICH_TEXT = ("rtf",)
# Zip files, by a folder or file that each kind has inside.
ZIPPED = {
    **dict.fromkeys(("xlsx", "xlsm", "xlsb", "xltx"), "xl/"),
    **dict.fromkeys(("docx", "docm", "dotx"), "word/"),
    **dict.fromkeys(("pptx", "pptm", "ppsx", "potx"), "ppt/"),
    **dict.fromkeys(("odt", "ott", "ods", "ots", "odp", "otp"), "content.xml"),
    **dict.fromkeys(("pages", "numbers", "key"), "index"),  # Index/, Index.zip, index.xml or index.apxl
}
EXTENSIONS = (*TEXT, "pdf", *IMAGES, *OLD_OFFICE, *RICH_TEXT, *ZIPPED)
IMAGE_STARTS = (b"\x89PNG", b"\xff\xd8\xff", b"GIF8", b"BM", b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+",
                b"\x00\x00\x01\x00", b"\x00\x00\x00\x0cjP  ", b"\xff\x4f\xff\x51", b"8BPS")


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


def _is_text(data: bytes) -> bool:
    return data.startswith((b"\xff\xfe", b"\xfe\xff")) or b"\x00" not in data[:8192]  # UTF-16, or no binary


def _is_zipped(data: bytes, inside: str) -> bool:
    try:
        entries = zipfile.ZipFile(BytesIO(data)).infolist()
    except zipfile.BadZipFile:
        return False
    if sum(e.file_size for e in entries) > MAX_UNZIPPED:
        raise UploadError("upload_too_big", 413)
    if inside == "index":  # Apple's: at the top, or in the document's folder
        return any(re.match(r"([^/]+/)?index(/|\.(zip|xml|apxl))", e.filename, re.IGNORECASE) for e in entries)
    return any(e.filename.startswith(inside) for e in entries)


def _looks_right(ext: str, data: bytes) -> bool:
    """The content matches the extension, so a renamed file is refused here, not in a tool."""
    if ext in ZIPPED:
        return _is_zipped(data, ZIPPED[ext])
    if ext == "pdf":
        return b"%PDF-" in data[:1024]
    if ext in IMAGES:  # any kind of picture: phones and websites often give them another's extension
        return (data.startswith(IMAGE_STARTS) or data[8:12] == b"WEBP" or data[4:8] == b"ftyp"
                or b"<svg" in data[:4096].lower())
    if ext in RICH_TEXT:
        return data.lstrip().startswith(b"{\\rtf")
    if ext in OLD_OFFICE and data.startswith(b"\xd0\xcf\x11\xe0"):
        return True
    if ext in OLD_OFFICE and data.startswith(b"PK"):  # a newer format under the old extension
        return any(_is_zipped(data, inside) for inside in ("xl/", "word/", "ppt/"))
    # Text; many systems export "Excel" and "Word" files that are a web page or a CSV.
    return ext not in ("ppt", "pps") and _is_text(data)


class UploadStore:
    def __init__(self, artifacts_dir: str | Path):
        self.dir = Path(artifacts_dir) / "uploads"

    def save(self, owner: str | None, filename: str, data: bytes, link: str | None = None) -> dict[str, Any]:
        """Keeps a file; `link`: the address of the Google file it is a copy of."""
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
                "owner": owner or "", "created": time.time(), **({"link": link} if link else {})}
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
        return {k: meta[k] for k in ("file_id", "filename", "ext", "size", "link") if k in meta}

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
        """The file, its details and the copies the MCP server converted it to (<file_id>.xlsx...)."""
        for path in self.dir.glob(f"{file_id}*"):
            path.unlink(missing_ok=True)


def size_label(size: int) -> str:
    return f"{size / 1024 / 1024:.1f} MB" if size >= 1024 * 1024 else f"{max(1, round(size / 1024))} KB"


def attachment_note(files: list[dict[str, Any]], unopened: list[tuple[str, str]] = ()) -> str:
    """What the model is told about a message's attachments, after the user's text. The file name
    is the user's; it is quoted as data. `unopened`: links to Google files that couldn't be read,
    each with the reason."""
    lines = [f"- {json.dumps(f['filename'], ensure_ascii=False)} (file_id {f['file_id']}, {f['ext']}, "
             f"{size_label(f['size'])}{', a copy of ' + f['link'] if f.get('link') else ''})" for f in files]
    lines += [f"- {link} could not be opened: {reason}" for link, reason in unopened]
    return "\n\n<attached_files>\n" + "\n".join(lines) + "\n</attached_files>" if lines else ""
