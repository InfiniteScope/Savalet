"""Build a small, anonymous, same-origin index for the download page."""

import json
import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError
from urllib.request import Request, urlopen


REPO = "InfiniteScope/Savalet"
API = f"https://api.github.com/repos/{REPO}/releases?per_page=50"


def catalog(releases):
    # Only public GitHub Releases, including explicitly marked previews. Never use
    # drafts, source archives, incomplete uploads or URLs supplied by other repos.
    index = []
    for item in sorted(releases, key=lambda r: r.get("published_at") or "", reverse=True):
        tag = item["tag_name"]
        if item["draft"] or not item["published_at"] or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
            continue
        base = f"https://github.com/{REPO}/releases/download/{tag}/"
        files = [
            a["name"] for a in item["assets"]
            if a["state"] == "uploaded" and a["size"] > 0
            and re.fullmatch(r"Savalet[_-][a-zA-Z0-9_.-]+\.(exe|dmg|deb)", a["name"])
            and a["browser_download_url"] == base + a["name"]
        ]
        if files:
            index.append({"version": tag[1:], "preview": item["prerelease"], "files": files})
    return {"public": True, "releases": index}


def fetch():
    req = Request(API, headers={"Accept": "application/vnd.github+json", "User-Agent": "Savalet-Site"})
    try:
        with urlopen(req, timeout=12) as response:
            if response.geturl() != API:
                raise ValueError("Unexpected repository redirect")
            return catalog(json.load(response))
    except HTTPError as error:
        if error.code != 404:
            raise
        return {"public": False, "releases": []}


def update(path):
    # Network errors and invalid responses leave the previous snapshot intact.
    data = json.dumps(fetch(), separators=(",", ":")) + "\n"
    if path.exists() and path.read_text(encoding="utf8") == data:
        return
    with NamedTemporaryFile(mode="w", encoding="utf8", dir=path.parent, delete=False) as stream:
        stream.write(data)
    os.chmod(stream.name, 0o644)
    os.replace(stream.name, path)


if __name__ == "__main__":
    update(Path(sys.argv[1]))
