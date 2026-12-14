# SPDX-License-Identifier: Apache-2.0
"""Prove uv can install a wheel bearing the release action's candidate version."""

import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path


def check(version: str) -> None:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+\.dev[0-9]+\+gha\.[0-9]+\.[0-9]+", version):
        raise ValueError(f"Unexpected candidate version: {version!r}")
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        name = "candidate_version_probe"
        wheel = root / f"{name}-{version}-py3-none-any.whl"
        info = f"{name}-{version}.dist-info"
        with zipfile.ZipFile(wheel, "w") as archive:
            archive.writestr(
                f"{info}/METADATA",
                f"Metadata-Version: 2.1\nName: candidate-version-probe\nVersion: {version}\n",
            )
            archive.writestr(
                f"{info}/WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
            )
            archive.writestr(
                f"{info}/RECORD", "".join(f"{info}/{entry},,\n" for entry in ("METADATA", "WHEEL", "RECORD"))
            )
        venv = root / "venv"
        subprocess.run(["uv", "venv", "--offline", "--no-cache", "--python", sys.executable, venv], check=True)
        python = venv / "bin" / "python"
        subprocess.run(
            ["uv", "pip", "install", "--offline", "--no-cache", "--no-deps", "--python", python, wheel], check=True
        )
        installed = subprocess.check_output(
            [python, "-c", "from importlib.metadata import version; print(version('candidate-version-probe'))"],
            text=True,
        ).strip()
        if installed != version:
            raise ValueError(f"Installed version {installed!r} does not match {version!r}")


if __name__ == "__main__":
    check(sys.argv[1])
