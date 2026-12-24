"""Offline checks for the local feedback downloader."""
import tempfile
import unittest
import zipfile
from pathlib import Path

from scripts.extract import extract


class ExtractTest(unittest.TestCase):
    def test_extracts_regular_files_and_never_overwrites(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with zipfile.ZipFile(root / "bundle.zip", "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("feedback.json", "{}")
                archive.writestr("shots/1.png", b"fixture")
            extract(root)
            self.assertEqual((root / "shots/1.png").read_bytes(), b"fixture")
            with self.assertRaises(FileExistsError):
                extract(root)

    def test_rejects_nonregular_entry(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with zipfile.ZipFile(root / "bundle.zip", "w") as archive:
                entry = zipfile.ZipInfo("feedback.json")
                entry.external_attr = 0o120777 << 16
                archive.writestr(entry, "not regular")
            with self.assertRaises(ValueError):
                extract(root)
            self.assertFalse((root / "feedback.json").exists())
