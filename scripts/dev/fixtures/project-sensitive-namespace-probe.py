#!/usr/bin/env python3
"""PAP-335 P1 counterexamples, NOT a namespace owner or production writer.

All paths and bytes are self-created inert TemporaryDirectory fixtures. No real
project, environment file, policy, guard, mount or host configuration is touched.
A successful probe witnesses an unsafe candidate; it does NOT qualify an effect.
"""
import ctypes
import errno
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


AT_FDCWD = -100
RENAME_NOREPLACE = 1
RENAME_EXCHANGE = 2


def renameat2(source, target, flags, target_dir=AT_FDCWD):
    # Use libc's typed wrapper, not architecture-specific syscall numbers.
    libc = ctypes.CDLL(None, use_errno=True)
    operation = libc.renameat2
    operation.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    operation.restype = ctypes.c_int
    if operation(AT_FDCWD, os.fsencode(source), target_dir, os.fsencode(target), flags) != 0:
        # No regular-rename fallback: unsupported mechanisms must fail the probe.
        raise OSError(ctypes.get_errno(), "renameat2 did not complete")


def advisory_locks(root, backend, target):
    file_fd = os.open(target, os.O_RDWR | os.O_NOFOLLOW)
    parent_fd = os.open(backend, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for fd in [file_fd, parent_fd]:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A separate process gets no inherited lock descriptors. Verify both
        # locks are effective before deliberately not participating in them.
        child = subprocess.run([sys.executable, "-c", '''
import fcntl, os, sys
from pathlib import Path
root = Path(sys.argv[1])
backend = root / "backend"
for path, flags in [(backend / "test.env", os.O_RDWR), (backend, os.O_RDONLY | os.O_DIRECTORY)]:
    fd = os.open(path, flags | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError("parent lock was not held")
        if path.is_file():
            assert os.pwrite(fd, b"changed", 0) == 7
    finally:
        os.close(fd)
os.rename(backend, root / "displaced")
backend.mkdir()
''', str(root)], env={}, close_fds=True, capture_output=True, timeout=5, check=False)
        assert child.returncode == 0, "Competing fixture process failed; output withheld"
        assert not child.stdout and not child.stderr, "Unexpected child output withheld"
        assert os.pread(file_fd, 7, 0) == b"changed"
        assert (root / "displaced/test.env").read_bytes() == b"changed"
        assert not target.exists()
        assert backend.stat().st_ino != os.fstat(parent_fd).st_ino
    finally:
        os.close(parent_fd)
        os.close(file_fd)


def exchange(root, _backend, target):
    before = target.stat()
    staged = root / "staged"
    staged.write_bytes(b"proposal")
    # Competing replacement after the final inode check, before exchange.
    displaced = root / "displaced"
    target.rename(displaced)
    target.write_bytes(b"unapproved occupant")
    replacement = target.stat()
    assert replacement.st_ino != before.st_ino
    renameat2(staged, target, RENAME_EXCHANGE)
    assert target.read_bytes() == b"proposal"
    assert staged.stat().st_ino == replacement.st_ino
    assert staged.read_bytes() == b"unapproved occupant"
    assert displaced.stat().st_ino == before.st_ino
    assert displaced.read_bytes() == b"initial"
    # Inspecting the exchanged-out inode can detect the error only AFTER the
    # unapproved destination association changed. No rollback is called safe.


def noreplace_parent(root, backend, target):
    staged = root / "staged"
    staged.write_bytes(b"proposal")
    fd = os.open(backend, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # Control: the syscall protects an existing leaf in the pinned parent.
        try:
            renameat2(staged, target.name, RENAME_NOREPLACE, fd)
        except FileExistsError as error:
            assert error.errno == errno.EEXIST
        else:
            raise AssertionError("NOREPLACE did not preserve an existing leaf")
        assert target.read_bytes() == b"initial"
        assert staged.read_bytes() == b"proposal"
        new_leaf = "created.env"
        before = backend.stat()
        assert os.fstat(fd).st_ino == before.st_ino
        assert not (backend / new_leaf).exists()
        # Even when the leaf is absent and NOREPLACE works as specified, it
        # does not bind the pinned directory to its approved project pathname.
        backend.rename(root / "displaced")
        backend.mkdir()
        renameat2(staged, new_leaf, RENAME_NOREPLACE, fd)
        assert not (backend / new_leaf).exists()
        assert (root / "displaced" / new_leaf).read_bytes() == b"proposal"
        assert (root / "displaced/test.env").read_bytes() == b"initial"
        assert backend.stat().st_ino != before.st_ino
    finally:
        os.close(fd)


SCENARIOS = {"advisory-locks": advisory_locks, "exchange": exchange, "noreplace-parent": noreplace_parent}


def main():
    scenario = sys.argv[1]
    with tempfile.TemporaryDirectory(prefix="pap335-namespace-") as directory:
        root = Path(directory)
        backend = root / "backend"
        backend.mkdir(mode=0o700)
        target = backend / "test.env"
        target.write_bytes(b"initial")
        target.chmod(0o600)
        SCENARIOS[scenario](root, backend, target)
    print(json.dumps({"scenario": scenario, "counterexampleObserved": True,
                      "contentsDisplayed": False, "productionBindingQualified": False}))


if __name__ == "__main__":
    main()
