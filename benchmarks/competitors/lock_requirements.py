"""Build a platform-specific requirements lock from pip's wheel resolution."""

import json
import sys
from pathlib import Path


def lock(report_path, lock_path):
    report = json.loads(Path(report_path).read_text(encoding="utf-8"))
    resolved = report["install"]
    if not resolved:
        raise ValueError("Resolve the requirements in a clean environment or use --ignore-installed.")
    lines = ["# CPython 3.12, Windows x64. Generated from pip's wheel resolution."]
    for item in sorted(resolved, key=lambda item: item["metadata"]["name"].lower()):
        package = item["metadata"]
        digest = item["download_info"]["archive_info"]["hashes"]["sha256"]
        lines.append(f'{package["name"]}=={package["version"]} --hash=sha256:{digest}')
    Path(lock_path).write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    lock(*sys.argv[1:])
