#!/usr/bin/env python3
"""PAP-335 inert Linux mechanism probe, NOT a production policy/effect adapter.

Only self-created TemporaryDirectory fixtures are opened. No real environment
file, policy store, approval, installed guard or project configuration is used.
"""
import errno
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SEALS = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL


def snapshot(path):
    # This demonstrates sealing only, not the production ingress/binding owner.
    payload = path.read_bytes()
    fd = os.memfd_create("pap335-inert-env", os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
    try:
        offset = 0
        while offset < len(payload):
            count = os.write(fd, payload[offset:])
            assert count > 0
            offset += count
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS, SEALS)
        assert fcntl.fcntl(fd, fcntl.F_GET_SEALS) & SEALS == SEALS
        return fd
    except BaseException:
        os.close(fd)
        raise


def consume(node, fds, cwd, expected, form="equals", inherited=False):
    argv = [node]
    for fd in fds:
        value = f"/proc/self/fd/{fd}"
        argv += [f"--env-file={value}"] if form == "equals" else ["--env-file", value]
    argv += ["-e", 'const a=require("node:assert/strict");'
             'a.equal(process.env.PAP335_FIXTURE_LOCATION,process.argv[1]);'
             'a.equal(process.argv[2],"literal argument");', expected, "literal argument"]
    result = subprocess.run(argv, cwd=cwd, env={"PAP335_FIXTURE_LOCATION": "process"} if inherited else {},
                            pass_fds=tuple(fds), capture_output=True, timeout=5, check=False)
    # Never include payloads, environment values or subprocess stderr in output.
    assert result.returncode == 0, "Node fixture assertion failed"
    assert not result.stdout and not result.stderr, "Unexpected child output withheld"


def denied(action):
    try:
        action()
    except OSError as error:
        assert error.errno == errno.EPERM
        return
    raise AssertionError("Sealed mutation unexpectedly succeeded")


def main():
    node = sys.argv[1]
    checks = 0
    with tempfile.TemporaryDirectory(prefix="pap335-sealed-") as directory:
        root = Path(directory)
        for relative, value in [("test.env", "root"), ("backend/test.env", "backend"),
                                ("frontend/deep/test.env", "nested")]:
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f"PAP335_FIXTURE_LOCATION={value}\n", encoding="utf-8")
        target = root / "backend/test.env"
        descriptors = [snapshot(root / name) for name in ["test.env", "backend/test.env", "frontend/deep/test.env"]]
        try:
            for form in ["equals", "space"]:
                consume(node, [descriptors[1]], root / "backend", "backend", form)
                consume(node, [descriptors[1]], root, "backend", form)
                consume(node, [descriptors[0]], root, "root", form)
                consume(node, [descriptors[2]], root / "frontend/deep", "nested", form)
                checks += 4
            # A source inode overwrite and subsequent pathname replacement no
            # longer change the immutable bytes Node will actually consume.
            target.write_text("PAP335_FIXTURE_LOCATION=changed\n", encoding="utf-8")
            consume(node, [descriptors[1]], root, "backend")
            target.rename(root / "moved.env")
            target.write_text("PAP335_FIXTURE_LOCATION=replacement\n", encoding="utf-8")
            consume(node, [descriptors[1]], root, "backend")
            checks += 2
            # Seals apply to the inode, including duplicate/reopened handles.
            fd = descriptors[1]
            alias = os.open(f"/proc/self/fd/{fd}", os.O_RDWR)
            duplicate = os.dup(fd)
            try:
                for handle in [fd, alias, duplicate]:
                    denied(lambda: os.pwrite(handle, b"X", 0))
                    denied(lambda: os.ftruncate(handle, 0))
                    denied(lambda: os.ftruncate(handle, 4096))
                    denied(lambda: fcntl.fcntl(handle, fcntl.F_ADD_SEALS, 0))
                    checks += 4
            finally:
                os.close(alias)
                os.close(duplicate)
            # Preserve Node's multiple-file precedence and process-env priority.
            consume(node, descriptors[:2], root, "backend")
            consume(node, descriptors[:2], root, "process", inherited=True)
            checks += 2
        finally:
            for fd in descriptors:
                os.close(fd)
    print(json.dumps({"probe": "sealed-env-snapshot", "checks": checks, "contentsDisplayed": False,
                      "pythonVersion": sys.version.split()[0], "productionBindingQualified": False}))


if __name__ == "__main__":
    main()
