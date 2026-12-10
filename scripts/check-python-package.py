#!/usr/bin/env python3
"""Build a wheel and verify an isolated install. Run with Python 3.11+."""

import argparse
import os
import shlex
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import venv
import zipfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--expected-version')
parser.add_argument('--output', type=Path, help='Retain the verified wheel in this directory')
parser.add_argument('--mypy-python', type=Path, help='Optional Python executable with mypy installed to run typing checks')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
package_version = tomllib.loads((root / 'python/pyproject.toml').read_text())['project']['version']
if args.expected_version and package_version != args.expected_version:
    raise ValueError('Python and release package versions differ')
with tempfile.TemporaryDirectory(prefix="acclimate-python-package-") as temporary:
    directory = Path(temporary)
    wheels = directory / "wheels"
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "wheel",
            "--no-deps",
            "--wheel-dir",
            str(wheels),
            str(root / "python"),
        ],
        check=True,
    )
    venv.EnvBuilder(with_pip=True).create(directory / "venv")
    python = (
        directory
        / "venv"
        / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    )
    (wheel,) = wheels.glob("acclimate_sdk-*.whl")
    with zipfile.ZipFile(wheel) as archive:
        wheel_entries = set(archive.namelist())
    required_entries = {
        "acclimate/py.typed",
        "acclimate/compatibility.py",
        "acclimate/integrations/__init__.py",
        "acclimate/integrations/claude.py",
        "acclimate/integrations/langchain.py",
        "acclimate/integrations/openai_agents.py",
        "acclimate/integrations/pydantic_ai.py",
    }
    missing_entries = sorted(required_entries - wheel_entries)
    if missing_entries:
        raise RuntimeError(f"Wheel is missing expected files: {missing_entries}")
    subprocess.run(
        [str(python), "-m", "pip", "install", "--no-index", "--no-deps", str(wheel)],
        check=True,
        cwd=directory,
    )
    subprocess.run(
        [
            str(python),
            "-I",
            "-c",
            "import acclimate; from acclimate import ("
            "AcclimateClient, AsyncDelivery, CompatibilityIssue, Delivery, "
            "assert_compatible, compatibility_issues, file_kind_for_path, "
            "payload_digest, prepare_files, resolve_and_cache, verify_payload_bytes); "
            "from acclimate.integrations import claude, langchain, openai_agents, pydantic_ai; "
            "from importlib.metadata import version; from pathlib import Path; import tempfile, os; "
            f"assert version('acclimate-sdk') == {package_version!r}; "
            "assert (Path(acclimate.__file__).resolve().parent / 'py.typed').is_file(); "
            "assert file_kind_for_path('skills/a/SKILL.md') == 'skill'; "
            "bundle={'version':{'id':'v1','bundleId':'b','parentVersionId':None,'digest':'sha256:test','createdAt':'now'},'payload':{'schemaVersion':1,'files':[{'path':'instructions.md','kind':'instruction','text':'Installed wheel content.'}]},'stale':False,'resolvedAt':0}; "
            "assert_compatible(bundle['payload'], 'claude'); "
            "assert compatibility_issues(bundle['payload'], 'codex') == []; "
            "assert callable(payload_digest) and callable(verify_payload_bytes); "
            "assert issubclass(type(claude), object) and all(hasattr(m, 'prepare') for m in (claude, langchain, openai_agents, pydantic_ai)); "
            "temporary=tempfile.TemporaryDirectory(); destination=os.path.realpath(temporary.name)+'/prepared'; "
            "prepared=prepare_files(bundle,destination); assert Path(prepared.files[0]['absolutePath']).read_text()=='Installed wheel content.'; "
            "prepared.cleanup(); assert not Path(prepared.files[0]['absolutePath']).exists(); temporary.cleanup(); print('Isolated Python wheel import and preparation passed.')",
        ],
        check=True,
        cwd=directory,
    )

    subprocess.run([str(python), "-I", "-m", "acclimate", "pull", "--help"], cwd=directory, check=True)
    # The only acclimate command on PATH is the TypeScript one; the wheel installs no script.
    if (python.parent / "acclimate").exists():
        raise RuntimeError("The wheel must not install an acclimate console script")

    subprocess.run([str(python), str(root / "python/tests/test_pull.py")],
                   cwd=directory, check=True,
                   env={**os.environ, "ACCLIMATE_TEST_PULL_BIN": shlex.join([str(python), "-I", "-m", "acclimate"])})

    if args.mypy_python:
        subprocess.run(
            [
                str(sys.executable),
                str(root / "python/tests/typing/check_installed.py"),
                "--consumer-python",
                str(python),
                "--mypy-python",
                str(args.mypy_python.absolute()),
            ],
            check=True,
            cwd=directory,
        )

    if args.output:
        args.output.mkdir(parents=True, exist_ok=True, mode=0o700)
        destination = args.output / wheel.name
        if destination.exists():
            raise FileExistsError('Retained wheel already exists')
        shutil.copyfile(wheel, destination)
