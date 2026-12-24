"""Safely extract feedback data from the freshly downloaded ZIP. No archive permissions are restored."""
import re
import stat
import sys
import zipfile
from pathlib import Path

FILE = re.compile(r"(feedback\.json|session\.md|session-raw\.txt|maa-log\.txt|shots/[1-9]\.(png|jpe?g|webp))")
MAX_FILES = 12
MAX_UNPACKED = 50 * 1024 * 1024


def extract(root: Path) -> None:
    with zipfile.ZipFile(root / "bundle.zip") as archive:
        entries = archive.infolist()
        names = {entry.filename for entry in entries}
        if not 0 < len(entries) <= MAX_FILES or len(names) != len(entries) or "feedback.json" not in names:
            raise ValueError("invalid feedback entries")
        remaining = MAX_UNPACKED
        for entry in entries:
            if (not FILE.fullmatch(entry.filename) or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)
                    or entry.external_attr & 0x10 or entry.flag_bits & 1 or entry.file_size > remaining):
                raise ValueError("invalid feedback entry")
            path = root / entry.filename
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as src, path.open("xb") as dst:
                size = 0
                for chunk in iter(lambda: src.read(64 * 1024), b""):
                    size += len(chunk)
                    remaining -= len(chunk)
                    if remaining < 0 or size > entry.file_size:
                        raise ValueError("invalid unpacked size")
                    dst.write(chunk)
                if size != entry.file_size:
                    raise ValueError("invalid unpacked size")


if __name__ == "__main__":
    extract(Path(sys.argv[1]))
