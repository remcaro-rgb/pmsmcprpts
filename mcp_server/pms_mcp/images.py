"""Pictures for the model: an attached image of any common kind, or the pages of a PDF, as PNG or
JPEG files of a size the Claude API takes."""

import io
import re
import threading
from xml.etree import ElementTree

from .documents import DocError

# The Claude API's limit per side when a conversation holds more than 20 images is 2000 pixels.
MAX_SIDE = 2000
PAGE_SIDE = 1600
MAX_PIXELS = 64_000_000  # decoded at once: 192 MB
MAX_PNG_BYTES = 1024 * 1024
MAX_PAGES = 5  # per call

Picture = tuple[bytes, str]  # the file and its MIME type

_pdfium = threading.Lock()  # PDFium can't be used from two threads at a time


def _open(data: bytes):
    """The opened (not yet decoded) image and its size. Pillow reads AVIF itself; HEIC needs its plugin."""
    from PIL import Image
    from pillow_heif import register_heif_opener

    register_heif_opener()
    # The pixel count is checked below, before anything is decoded, with a message for the user.
    Image.MAX_IMAGE_PIXELS = None
    image = Image.open(io.BytesIO(data))
    size = image.size
    if image.format == "JPEG":  # a big photo is decoded at 1/2, 1/4 or 1/8 of its size
        image.draft("RGB", (MAX_SIDE, MAX_SIDE))
    if image.width * image.height > MAX_PIXELS:
        raise DocError(f"The picture is too large ({image.width} x {image.height} pixels). Ask for a smaller one.")
    return image, f"{size[0]} x {size[1]}"


def _encode(image, side: int) -> Picture:
    """Upright, on white where transparent, at most `side` pixels wide or high, without metadata
    (a phone's photo says where it was taken). PNG while that is small: text stays sharp."""
    from PIL import Image, ImageOps

    image = ImageOps.exif_transpose(image)
    if image.mode.startswith(("I", "F")):  # 16-bit and float greys: spread over 8 bits
        low, high = image.getextrema()
        scale = 255 / ((high - low) or 1)
        image = image.convert("F").point(lambda v: v * scale - low * scale).convert("L")
    if image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
        image = image.convert("RGBA")
        image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), image)
    image = image.convert("RGB")
    image.thumbnail((side, side), Image.Resampling.LANCZOS)
    clean = Image.new("RGB", image.size)
    clean.paste(image)
    out = io.BytesIO()
    clean.save(out, "PNG")
    if out.tell() <= MAX_PNG_BYTES:
        return out.getvalue(), "image/png"
    out = io.BytesIO()
    clean.save(out, "JPEG", quality=85)
    return out.getvalue(), "image/jpeg"


def _svg_png(data: bytes) -> bytes:
    """An SVG drawing as a PNG. Links to other files or addresses are taken out first: the
    renderer would open them."""
    import vl_convert

    root = ElementTree.fromstring(data)
    for element in root.iter():
        for name, value in list(element.attrib.items()):
            if name.rsplit("}", 1)[-1] == "href" and not re.match(r"\s*(#|data:image/(png|jpe?g|gif|webp)[;,])", value, re.I):
                del element.attrib[name]
    box = re.findall(r"[\d.]+(?:e[+-]?\d+)?", root.get("viewBox", ""))
    sizes = [re.match(r"\s*([\d.]+)\s*(px)?\s*$", root.get(side, "")) for side in ("width", "height")]
    if all(sizes):
        width, height = (float(m.group(1)) for m in sizes)
    elif len(box) == 4:
        width, height = float(box[2]), float(box[3])
        root.set("width", str(width))
        root.set("height", str(height))
    else:
        width = height = 1000.0
        root.set("width", "1000")
        root.set("height", "1000")
    scale = min(PAGE_SIDE / max(width, height, 1e-6), 20)
    return vl_convert.svg_to_png(ElementTree.tostring(root, encoding="unicode"), scale=scale)


def picture(data: bytes, filename: str, start_page: int = 1) -> tuple[list[Picture], int, str]:
    """An image file's pictures, how many it has (more than one for a scan of several pages saved
    as TIFF; an animation counts as its first frame) and its size in pixels."""
    try:
        if b"<svg" in data[:4096].lower():
            data = _svg_png(data)
        image, size = _open(data)
        pages = getattr(image, "n_frames", 1) if image.format == "TIFF" else 1
        if pages == 1:
            return [_encode(image, MAX_SIDE)], 1, size
        shown = []
        for i in range(start_page - 1, min(pages, start_page - 1 + MAX_PAGES)):
            image.seek(i)
            shown.append(_encode(image.copy(), PAGE_SIDE))
        return shown, pages, size
    except DocError:
        raise
    except Exception as e:
        raise DocError(f"{filename} could not be opened as a picture ({type(e).__name__}). It may be damaged; "
                       "ask for it as JPG or PNG.") from None


def pdf_pages(data: bytes, filename: str, start_page: int = 1) -> tuple[list[Picture], int]:
    """Pictures of up to MAX_PAGES pages of a PDF from start_page, and its number of pages."""
    import pypdfium2

    try:
        with _pdfium:
            pdf = pypdfium2.PdfDocument(data)
            try:
                shown = []
                for i in range(start_page - 1, min(len(pdf), start_page - 1 + MAX_PAGES)):
                    page = pdf[i]
                    scale = PAGE_SIDE / max(*page.get_size(), 1)
                    shown.append(_encode(page.render(scale=scale).to_pil(), PAGE_SIDE))
                return shown, len(pdf)
            finally:
                pdf.close()
    except Exception as e:
        raise DocError(f"{filename} could not be read as a PDF ({type(e).__name__}); it may be damaged or "
                       "password-protected.") from None
