"""A mail server for the browser tests: takes any message and keeps it as a file, <n>.eml, in a
folder the tests read.

    python web/e2e/fake_smtp.py --port 8105 --folder /tmp/pms-mail-e2e
"""

import argparse
import asyncio
import shutil
from pathlib import Path


def handler(folder: Path):
    count = 0

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        nonlocal count

        def say(line: str) -> None:
            writer.write(f"{line}\r\n".encode())

        say("220 test mail server")
        while line := await reader.readline():
            verb = line[:4].upper().strip()
            if verb == b"DATA":
                say("354 go on")
                await writer.drain()
                lines = []
                while (part := await reader.readline()) not in (b".\r\n", b""):
                    lines.append(part[1:] if part.startswith(b"..") else part)
                count += 1
                partial = folder / f"{count}.part"
                partial.write_bytes(b"".join(lines))
                partial.rename(folder / f"{count}.eml")  # whole, or not there yet
            say("221 bye" if verb == b"QUIT" else "250 ok")
            await writer.drain()
            if verb == b"QUIT":
                break
        writer.close()

    return serve


async def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--folder", type=Path, required=True)
    args = p.parse_args()
    shutil.rmtree(args.folder, ignore_errors=True)
    args.folder.mkdir(parents=True)
    server = await asyncio.start_server(handler(args.folder), "127.0.0.1", args.port, limit=2**20)
    await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
