"""Google Docs, Sheets and Slides, read from their links: Google exports the file as Word, Excel or
PowerPoint, and the copy is kept like an attached file (uploads.py).

The export needs no Google account here, so it works for files shared with "Anyone with the link".
"""

import asyncio
import logging
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import unquote, urljoin, urlsplit

import httpx2

from .uploads import MAX_BYTES, MAX_FILES_PER_MESSAGE, UploadError, UploadStore

log = logging.getLogger(__name__)

# /document/d/<id>/edit..., also with an account (/u/1/) or a company's domain (/a/hotel.com/).
LINK = re.compile(r"https?://docs\.google\.com/(?:a/[^/\s]+/)?(document|spreadsheets|presentation)/(?:u/\d+/)?"
                  r"d/([A-Za-z0-9_-]{15,})(?:[/?#][^\s<>\"'`|\\^{}\[\]]*)?")
RESOURCE_KEY = re.compile(r"[?&]resourcekey=([A-Za-z0-9_-]+)")
EXPORTS = {"document": ("export?format=docx", "docx", "Google Docs"),
           "spreadsheets": ("export?format=xlsx", "xlsx", "Google Sheets"),
           "presentation": ("export/pptx", "pptx", "Google Slides")}
MAX_REDIRECTS = 5
TIMEOUT = httpx2.Timeout(45, connect=10)


@dataclass(frozen=True)
class GoogleFile:
    kind: str
    id: str
    resource_key: str | None = None

    @property
    def link(self) -> str:
        return f"https://docs.google.com/{self.kind}/d/{self.id}"

    @property
    def export_url(self) -> str:
        url = f"{self.link}/{EXPORTS[self.kind][0]}"
        return f"{url}{'&' if '?' in url else '?'}resourcekey={self.resource_key}" if self.resource_key else url


def find_links(text: str) -> list[GoogleFile]:
    """The Google files a text links to, each once."""
    found: dict[str, GoogleFile] = {}
    for m in LINK.finditer(text):
        key = RESOURCE_KEY.search(m.group(0))
        found.setdefault(m.group(2), GoogleFile(m.group(1), m.group(2), key.group(1) if key else None))
    return list(found.values())


def _filename(disposition: str, file: GoogleFile) -> str:
    """The file's name in Google, from the download's Content-Disposition."""
    _, ext, product = EXPORTS[file.kind]
    m = re.search(r"filename\*\s*=\s*UTF-8''([^;]+)", disposition, re.IGNORECASE)
    name = unquote(m.group(1)) if m else ""
    if not name and (m := re.search(r'filename\s*=\s*"([^"]+)"', disposition)):
        name = m.group(1)
    name = name.strip() or product
    return name if name.lower().endswith(f".{ext}") else f"{name}.{ext}"


class GoogleFiles:
    def __init__(self, uploads: UploadStore, transport: httpx2.AsyncBaseTransport | None = None):
        self.uploads = uploads
        self.transport = transport  # tests

    async def fetch(self, owner: str | None, link: str) -> dict[str, Any]:
        """Keeps a copy of the file a link leads to, for this user. Raises UploadError."""
        files = find_links(link)
        if not files:
            raise UploadError("google_link")
        return await self._import(owner, files[0])

    async def attach(self, owner: str | None, text: str, files: list[dict[str, Any]],
                     limit: int = MAX_FILES_PER_MESSAGE) -> tuple[list[dict[str, Any]], list[tuple[str, str]]]:
        """Copies of the Google files linked in a message, besides the ones already in `files`, and
        the links that couldn't be opened, each with the error's code (prompts.MESSAGES)."""
        have = {f.get("link") for f in files}
        wanted = [f for f in find_links(text) if f.link not in have]
        room = max(0, limit - len(files))
        results = await asyncio.gather(*(self._import(owner, f) for f in wanted[:room]), return_exceptions=True)
        copies, unopened = [], [(f.link, "upload_too_many") for f in wanted[room:]]
        for file, result in zip(wanted, results):
            if isinstance(result, UploadError):
                unopened.append((file.link, result.code))
            elif isinstance(result, BaseException):
                raise result
            else:
                copies.append(result)
        return copies, unopened

    async def _import(self, owner: str | None, file: GoogleFile) -> dict[str, Any]:
        try:
            name, data = await self._download(file)
        except httpx2.HTTPError as e:
            log.warning("could not download a Google file (%s)", type(e).__name__)
            raise UploadError("google_failed", 502) from None
        try:
            return await asyncio.to_thread(self.uploads.save, owner, name, data, file.link)
        except UploadError as e:
            # A page instead of the file.
            raise UploadError("google_failed", 502) if e.code in ("upload_damaged", "upload_empty") else e from None

    async def _download(self, file: GoogleFile) -> tuple[str, bytes]:
        url = file.export_url
        async with httpx2.AsyncClient(transport=self.transport, timeout=TIMEOUT, follow_redirects=False) as http:
            for _ in range(MAX_REDIRECTS + 1):
                async with http.stream("GET", url) as r:
                    if r.is_redirect:
                        url = urljoin(url, r.headers.get("location", ""))
                        self._check_host(url)
                        continue
                    if r.status_code in (401, 403):
                        raise UploadError("google_private", 403)
                    if r.status_code in (404, 410):
                        raise UploadError("google_missing", 404)
                    if r.status_code != 200:
                        log.warning("Google answered HTTP %s to an export", r.status_code)
                        raise UploadError("google_failed", 502)
                    data = bytearray()
                    async for chunk in r.aiter_bytes():
                        data += chunk
                        if len(data) > MAX_BYTES:
                            raise UploadError("upload_too_big", 413)
                    return _filename(r.headers.get("content-disposition", ""), file), bytes(data)
        raise UploadError("google_failed", 502)

    @staticmethod
    def _check_host(url: str) -> None:
        """Only Google's own servers are followed; its sign-in page means that the file is private."""
        parts = urlsplit(url)
        host = parts.hostname or ""
        if host == "accounts.google.com":
            raise UploadError("google_private", 403)
        if parts.scheme != "https" or not host.endswith((".google.com", ".googleusercontent.com")):
            raise UploadError("google_failed", 502)
