"""Prints small copies of the pictures in a folder as text, in the order they were taken: for whoever
can read a run's log but not download its artifacts. `python screens.py --read LOG FOLDER` writes
them back as files."""

import base64
import io
import re
import sys
from pathlib import Path

WIDTH, CHUNK = 420, 4000


def write(folder: Path) -> None:
    from PIL import Image

    for n, path in enumerate(sorted(folder.rglob("*.png"), key=lambda p: p.stat().st_mtime), 1):
        picture = Image.open(path).convert("RGB")
        picture.thumbnail((WIDTH, WIDTH * 4))
        out = io.BytesIO()
        picture.save(out, "JPEG", quality=70)
        text = base64.b64encode(out.getvalue()).decode()
        name = re.sub(r"[^A-Za-z0-9]+", "-", path.stem).strip("-")
        for at in range(0, len(text), CHUNK):
            print(f"screen {n:02}-{name} {text[at:at + CHUNK]}")


def read(log: Path, folder: Path) -> None:
    pictures: dict[str, str] = {}
    for name, text in re.findall(r"screen (\S+) (\S+)$", log.read_text(), re.M):
        pictures[name] = pictures.get(name, "") + text
    folder.mkdir(parents=True, exist_ok=True)
    for name, text in pictures.items():
        (folder / f"{name}.jpg").write_bytes(base64.b64decode(text))


if sys.argv[1] == "--read":
    read(Path(sys.argv[2]), Path(sys.argv[3]))
else:
    write(Path(sys.argv[1]))
