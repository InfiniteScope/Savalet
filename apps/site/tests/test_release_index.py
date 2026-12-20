"""Offline tests for the public release mirror. No repository credentials."""

from pathlib import Path
import sys
import tempfile
from unittest import TestCase, main
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import release_index as index


def release(version, date, preview=False):
    name = f"Savalet_{version}_x64-setup.exe"
    url = f"https://github.com/InfiniteScope/Savalet/releases/download/v{version}/{name}"
    return dict(tag_name="v" + version, draft=False, published_at=date, prerelease=preview,
                assets=[dict(name=name, state="uploaded", size=4096, browser_download_url=url)])


class PublicIndex(TestCase):
    def test_only_completed_public_assets_newest_first(self):
        newest = release("2.0.0", "2026-04-20", True)
        asset = newest["assets"][0]
        newest["assets"].extend([
            dict(asset, size=0),
            dict(asset, state="open"),
            dict(asset, browser_download_url="https://example.org/other.exe"),
            dict(asset, name="../secret.exe"),
        ])
        older = release("1.0.0", "2026-04-02")
        result = index.catalog([older, newest, dict(older, draft=True),
                                dict(older, published_at=None), dict(older, tag_name="dev")])
        self.assertEqual(result, {"public": True, "releases": [
            {"version": "2.0.0", "preview": True, "files": ["Savalet_2.0.0_x64-setup.exe"]},
            {"version": "1.0.0", "preview": False, "files": ["Savalet_1.0.0_x64-setup.exe"]},
        ]})
        self.assertEqual(index.catalog([]), {"public": True, "releases": []})

    def test_private_or_transient_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "releases.json"
            with patch.object(index, "urlopen", side_effect=HTTPError(index.API, 404, "", {}, None)):
                index.update(output)
            self.assertEqual(output.read_text().strip(), '{"public":false,"releases":[]}')
            output.write_text("previous")
            with patch.object(index, "urlopen", side_effect=HTTPError(index.API, 429, "", {}, None)):
                with self.assertRaises(HTTPError):
                    index.update(output)
            self.assertEqual(output.read_text(), "previous")


if __name__ == "__main__":
    main()
