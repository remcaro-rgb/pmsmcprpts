"""Older Office, LibreOffice and Apple iWork files, turned into the formats uploads.py reads
(.xlsx, .docx, .pptx) or into a PDF, with LibreOffice running without a window.

Uploaded files are untrusted: LibreOffice runs with its own empty profile, no macros, none of this
server's environment (tokens, database address), and doesn't follow a document's links to other
files or addresses.
"""

import io
import logging
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import warnings
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

from .documents import DocError

log = logging.getLogger(__name__)

TIMEOUT_SECONDS = 90
IWORK = ("pages", "numbers", "key")
# How to open a binary .doc: Word 97 to 2003, then Word 6 and 95. Left to guess, LibreOffice opens
# a damaged one as plain text, and its bytes would be read as if they were the document's words.
WORD_FILTERS = ("MS Word 97", "MS Word 95")
# TSWP.StorageArchive: the message type that holds text in iWork's .iwa files.
IWA_TEXT_TYPES = (2001, 2005)
MAX_IWA_BYTES = 100 * 1024 * 1024

_lock = threading.Lock()  # one LibreOffice at a time: they share the profile (and the memory)
_profile: str | None = None

# org.openoffice.* settings: (path, name, value).
SETTINGS = (
    ("Office.Common/Security/Scripting", "DisableMacrosExecution", "true"),
    ("Office.Common/Security/Scripting", "MacroSecurityLevel", "3"),
    ("Office.Common/Security/Scripting", "BlockUntrustedRefererLinks", "true"),
    ("Office.Common/Security/Scripting", "DisableActiveContent", "true"),
    ("Office.Calc/Content/Update", "Link", "2"),    # never
    ("Office.Writer/Content/Update", "Link", "2"),  # never
    # Any address a document still asks for goes to a proxy that isn't there.
    ("Inet/Settings", "ooInetProxyType", "2"),
    ("Inet/Settings", "ooInetHTTPProxyName", "127.0.0.1"),
    ("Inet/Settings", "ooInetHTTPProxyPort", "9"),
    ("Inet/Settings", "ooInetHTTPSProxyName", "127.0.0.1"),
    ("Inet/Settings", "ooInetHTTPSProxyPort", "9"),
    ("Inet/Settings", "ooInetNoProxy", ""),
)


def _profile_dir() -> str:
    global _profile
    if _profile is None or not os.path.isdir(_profile):
        _profile = tempfile.mkdtemp(prefix="pms-soffice-")
        items = "".join(
            f'<item oor:path="/org.openoffice.{path}"><prop oor:name="{name}" oor:op="fuse">'
            f"<value>{escape(value)}</value></prop></item>" for path, name, value in SETTINGS)
        user = Path(_profile, "user")
        user.mkdir()
        (user / "registrymodifications.xcu").write_text(
            '<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry" '
            'xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            f"{items}</oor:items>")
    return _profile


def convert(data: bytes, ext: str, to: str, filename: str, infilter: str | None = None) -> bytes:
    """The file as `to` ("xlsx", "docx", "pptx" or "pdf"). Raises DocError if it can't be opened."""
    program = shutil.which("soffice") or shutil.which("libreoffice")
    if not program:
        raise DocError(f"This server can't open .{ext} files (LibreOffice isn't installed). Ask for the file "
                       "as .xlsx, .docx, .pptx or PDF.")
    word = ext == "doc" and data.startswith(b"\xd0\xcf\x11\xe0")
    with _lock, tempfile.TemporaryDirectory(prefix="pms-convert-") as work:
        source, result = Path(work, f"input.{ext}"), Path(work, "out", f"input.{to}")
        source.write_bytes(data)
        for name in WORD_FILTERS if word else (infilter,):
            output = _run(program, source, to, name, filename)
            if result.is_file() and result.stat().st_size:
                return result.read_bytes()
            log.warning("LibreOffice could not convert a .%s to .%s: %s", ext, to, output[-500:])
    raise DocError(f"{filename} could not be opened. It may be damaged or password-protected; ask for "
                   "the file without a password, or for a PDF.")


def _run(program: str, source: Path, to: str, infilter: str | None, filename: str) -> str:
    """Runs LibreOffice, which writes the converted file to out/, and returns what it printed."""
    work, profile = source.parent, _profile_dir()
    command = [program, f"-env:UserInstallation={Path(profile).as_uri()}", "--headless", "--norestore",
               "--nolockcheck", *([f"--infilter={infilter}"] if infilter else []),
               "--convert-to", to, "--outdir", str(work / "out"), str(source)]
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": profile, "LANG": "C.UTF-8"}
    process = subprocess.Popen(command, cwd=work, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, start_new_session=True)
    try:
        output, _ = process.communicate(timeout=TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        _kill(process)
        raise DocError(f"{filename} took too long to open. Ask for a smaller file, or for a PDF.") from None
    return output.decode(errors="replace")


def _kill(process: subprocess.Popen) -> None:
    """`soffice` starts the program that does the work as a child: both are stopped."""
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (AttributeError, ProcessLookupError, PermissionError):
        process.kill()
    process.communicate()


# ---------- Apple iWork ----------

def _iwa_archives(data: bytes) -> dict[str, bytes]:
    """The .iwa files of a document saved by iWork 2013 or later ({} for older ones)."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            inner = next((n for n in z.namelist() if n == "Index.zip" or n.endswith("/Index.zip")), None)
            if inner:  # a document that was a folder: its index is a zip in the zip
                return _iwa_archives(z.read(inner))
            files = [i for i in z.infolist() if i.filename.endswith(".iwa")]
            if sum(i.file_size for i in files) > MAX_IWA_BYTES:
                return {}
            return {i.filename: z.read(i) for i in files}
    except (zipfile.BadZipFile, RuntimeError, KeyError):
        return {}


def _iwa_messages(data: bytes):
    """(type, payload) of each message in an .iwa file: snappy blocks (a 0 byte and the block's
    length in 3 bytes) holding, one after another, an ArchiveInfo with its length and its messages."""
    import snappy
    from numbers_parser.generated.TSPArchiveMessages_pb2 import ArchiveInfo

    raw, at = bytearray(), 0
    while at + 4 <= len(data) and data[at] == 0:
        size = int.from_bytes(data[at + 1:at + 4], "little")
        raw += snappy.uncompress(data[at + 4:at + 4 + size])
        at += 4 + size
    raw, at = bytes(raw), 0
    while at < len(raw):
        size = shift = 0
        while True:
            byte = raw[at]
            size |= (byte & 0x7F) << shift
            at, shift = at + 1, shift + 7
            if not byte & 0x80:
                break
        info = ArchiveInfo.FromString(raw[at:at + size])
        at += size
        for message in info.message_infos:
            yield message.type, raw[at:at + message.length]
            at += message.length


def iwork_text(data: bytes) -> str:
    """The text written in a Pages or Keynote document, without its layout: what is left to read
    when LibreOffice doesn't know the version that saved it. "" for documents before 2013."""
    from numbers_parser.generated.TSWPArchives_pb2 import StorageArchive

    texts = []
    for name, archive in sorted(_iwa_archives(data).items()):
        if re.search(r"(Master|Template)Slide|Stylesheet|Metadata|ViewState", name):
            continue  # the theme's placeholders ("Title Text"), not the document's words
        try:
            for type_, payload in _iwa_messages(archive):
                if type_ in IWA_TEXT_TYPES:
                    texts += StorageArchive.FromString(payload).text
        except Exception as e:  # noqa: BLE001 - one unreadable part doesn't hide the others
            log.info("unreadable %s in an iWork document (%s)", name, type(e).__name__)
    lines = re.sub(r"[\u2028\u2029\x0b\x0c\r]", "\n", "\n".join(texts))
    lines = re.sub(r"[\ufffc\x00-\x08\x0e-\x1f]", "", lines)
    return "\n".join(line.strip() for line in lines.split("\n") if line.strip())


def iwork_preview(data: bytes, suffix: str) -> bytes | None:
    """What iWork saves for previews: "preview.jpg" (the first page, since 2013) or
    "QuickLook/Preview.pdf" (the whole document, before)."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            name = next((n for n in z.namelist() if n == suffix or n.endswith("/" + suffix)), None)
            return z.read(name) if name else None
    except (zipfile.BadZipFile, RuntimeError):
        return None


def numbers_to_xlsx(data: bytes) -> bytes | None:
    """A Numbers document's tables as a workbook, one sheet per table, with the values their
    formulas show. None for versions numbers-parser doesn't know (LibreOffice opens the old ones)."""
    if not _iwa_archives(data):
        return None
    from numbers_parser import Document
    from openpyxl import Workbook

    with tempfile.TemporaryDirectory(prefix="pms-convert-") as work, warnings.catch_warnings():
        warnings.simplefilter("ignore")
        path = Path(work, "input.numbers")
        path.write_bytes(data)
        try:
            book = Workbook()
            book.remove(book.active)
            for sheet in Document(str(path)).sheets:
                for table in sheet.tables:
                    title = sheet.name if len(sheet.tables) == 1 else f"{sheet.name} - {table.name}"
                    ws = book.create_sheet(re.sub(r"[\\/*?:\[\]]", " ", title)[:31])
                    for r, row in enumerate(table.iter_rows(values_only=True), start=1):
                        for c, value in enumerate(row, start=1):
                            cell = ws.cell(r, c, value)
                            if isinstance(value, str):
                                cell.data_type = "s"  # words that start with "=" aren't a formula
            out = io.BytesIO()
            book.save(out)
            return out.getvalue()
        except Exception as e:  # noqa: BLE001 - LibreOffice is tried next
            log.info("numbers-parser could not read a document (%s: %s)", type(e).__name__, e)
            return None
