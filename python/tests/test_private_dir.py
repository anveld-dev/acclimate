"""Which symlinked path ancestors the private cache and destination directories accept."""

import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import unittest
from unittest.mock import patch

from acclimate import (
    AcclimateClient,
    DeliveryError,
    HttpRequest,
    HttpResponse,
    prepare_files,
    resolve_and_cache,
)
from acclimate import delivery

FIXTURES = Path(__file__).resolve().parents[2] / "contracts" / "fixtures"
PAYLOAD = (FIXTURES / "bundle-v1.json").read_bytes()
VERSION = json.loads((FIXTURES / "version-v1.json").read_bytes())
BUNDLE = {"version": VERSION, "payload": json.loads(PAYLOAD), "resolvedAt": 0, "stale": False}


def _transport(request: HttpRequest) -> HttpResponse:
    if request.url.endswith("/payload"):
        return HttpResponse(200, {}, PAYLOAD)
    return HttpResponse(200, {}, json.dumps(VERSION).encode())


def _system_symlink_ancestor(path: str) -> str | None:
    """The first ancestor of ``path`` that is a root-owned symlink in a directory only root can write."""
    current = "/"
    for part in Path(os.path.abspath(path)).parts[1:]:
        parent = os.lstat(current)
        current = os.path.join(current, part)
        info = os.lstat(current)
        if (
            stat.S_ISLNK(info.st_mode)
            and info.st_uid == 0
            and parent.st_uid == 0
            and not parent.st_mode & 0o022
        ):
            return current
    return None


class PrivateDirectoryTest(unittest.TestCase):
    def setUp(self) -> None:
        self.client = AcclimateClient("https://service.example", "tok", "scope", transport=_transport)

    def scratch(self, base: str | None = None) -> str:
        directory = tempfile.mkdtemp(prefix="acclimate-private-dir-", dir=base)
        self.addCleanup(shutil.rmtree, directory, ignore_errors=True)
        return directory

    def stage(self, destination: str) -> str:
        with prepare_files(BUNDLE, destination) as prepared:
            self.assertTrue(prepared.files)
            for file in prepared.files:
                self.assertTrue(os.path.isfile(file["absolutePath"]))
        return destination

    def cache(self, directory: str) -> None:
        version = resolve_and_cache(
            self.client, "p", "b1", cache_dir=directory, version_id="v1"
        )
        self.assertEqual(version["version"]["id"], "v1")
        self.assertTrue(any(len(name) == 64 for name in os.listdir(directory)))

    def assert_refused(self, code: str, action, path: str) -> None:
        with self.assertRaises(DeliveryError) as raised:
            action(path)
        self.assertEqual(raised.exception.code, code)

    def test_cache_and_destination_work_under_system_symlinked_temp_roots(self) -> None:
        # macOS ships /tmp and /var (the parent of tempfile.gettempdir()) as root-owned symlinks.
        bases = [
            base
            for base in dict.fromkeys(("/tmp", tempfile.gettempdir()))
            if os.path.isdir(base) and _system_symlink_ancestor(base)
        ]
        if not bases:
            self.skipTest("this platform's temporary directories are not behind system symlinks")
        for base in bases:
            with self.subTest(base=base):
                root = self.scratch(base)
                self.assertNotEqual(os.path.realpath(root), root)
                self.cache(os.path.join(root, "cache"))
                self.stage(os.path.join(root, "nested", "dest"))
                for created in ("cache", "nested", "nested/dest"):
                    info = os.lstat(os.path.join(root, created))
                    self.assertEqual(stat.S_IMODE(info.st_mode), 0o700)
                    self.assertEqual(info.st_uid, os.geteuid())
                # The link itself leads to a directory that is not private to this user.
                self.assert_refused("unsafe_destination", self.stage, _system_symlink_ancestor(base))

    def test_user_created_symlink_ancestors_are_refused(self) -> None:
        root = os.path.realpath(self.scratch())
        target = os.path.join(root, "real")
        os.mkdir(target, 0o700)
        os.symlink(target, os.path.join(root, "absolute"))
        os.symlink("real", os.path.join(root, "relative"))
        for link in ("absolute", "relative"):
            with self.subTest(link=link):
                self.assert_refused("unsafe_cache", self.cache, os.path.join(root, link, "cache"))
                self.assert_refused("unsafe_destination", self.stage, os.path.join(root, link, "dest"))
                self.assert_refused("unsafe_destination", self.stage, os.path.join(root, link))
        self.assertEqual(os.listdir(target), [])

        # Root owns /tmp, but not a link this user drops into it.
        if os.path.isdir("/tmp") and os.access("/tmp", os.W_OK):
            link = os.path.join("/tmp", "acclimate-user-link-" + os.urandom(8).hex())
            os.symlink(target, link)
            self.addCleanup(os.unlink, link)
            self.assert_refused("unsafe_cache", self.cache, os.path.join(link, "cache"))
            self.assert_refused("unsafe_destination", self.stage, os.path.join(link, "dest"))
            self.assertEqual(os.listdir(target), [])

    def test_root_follows_only_links_held_in_the_filesystem_root(self) -> None:
        # Root owns every link its own tools make, so ownership cannot mark a system link.
        self.enterContext(patch.object(delivery, "_SYSTEM_UID", os.geteuid()))
        self.enterContext(patch.object(delivery, "_runs_as_root", lambda: True))
        root = os.path.realpath(self.scratch())
        target = os.path.join(root, "real")
        os.mkdir(target, 0o700)
        os.symlink(target, os.path.join(root, "checked-out"))
        self.assert_refused("unsafe_cache", self.cache, os.path.join(root, "checked-out", "cache"))
        self.assert_refused("unsafe_destination", self.stage, os.path.join(root, "checked-out"))
        self.assertEqual(os.listdir(target), [])

    def test_system_symlinks_are_walked_under_the_same_rules(self) -> None:
        # Stand in for root: this user's links, in this user's private directories, count as system links.
        self.enterContext(patch.object(delivery, "_SYSTEM_UID", os.geteuid()))
        self.enterContext(patch.object(delivery, "_runs_as_root", lambda: False))
        root = os.path.realpath(self.scratch())
        real = os.path.join(root, "real")
        os.makedirs(os.path.join(real, "inner"), 0o700)
        os.mkdir(os.path.join(root, "sub"), 0o700)
        os.symlink("real", os.path.join(root, "relative"))
        os.symlink(real, os.path.join(root, "absolute"))
        os.symlink("../real/./inner", os.path.join(root, "sub", "dotted"))
        os.symlink("relative", os.path.join(root, "chained"))
        for link, resolved in (
            ("relative", real),
            ("absolute", real),
            ("sub/dotted", os.path.join(real, "inner")),
            ("chained", real),
        ):
            with self.subTest(link=link):
                name = "dest-" + link.replace("/", "-")
                self.stage(os.path.join(root, link, name))
                info = os.lstat(os.path.join(resolved, name))
                self.assertTrue(stat.S_ISDIR(info.st_mode))
                self.assertEqual(stat.S_IMODE(info.st_mode), 0o700)
        self.cache(os.path.join(root, "relative", "cache"))

        with self.subTest("the directory a link leads to must still be private"):
            os.mkdir(os.path.join(real, "private"), 0o700)
            os.symlink("real/private", os.path.join(root, "final"))
            self.stage(os.path.join(root, "final"))
            os.mkdir(os.path.join(real, "shared"))
            os.chmod(os.path.join(real, "shared"), 0o755)
            os.symlink("real/shared", os.path.join(root, "final-shared"))
            for path in ("relative/shared", "final-shared"):
                self.assert_refused("unsafe_destination", self.stage, os.path.join(root, path))
                self.assert_refused("unsafe_cache", self.cache, os.path.join(root, path))
            self.assertEqual(os.listdir(os.path.join(real, "shared")), [])

        with self.subTest("links that loop or lead to a file"):
            os.symlink("loop-b", os.path.join(root, "loop-a"))
            os.symlink("loop-a", os.path.join(root, "loop-b"))
            self.assert_refused("unsafe_destination", self.stage, os.path.join(root, "loop-a", "dest"))
            Path(real, "file").write_text("not a directory", encoding="utf-8")
            os.symlink("real/file", os.path.join(root, "to-file"))
            self.assert_refused("unsafe_destination", self.stage, os.path.join(root, "to-file", "dest"))

        with self.subTest("a link other users could replace"):
            shared = os.path.join(root, "shared")
            os.mkdir(shared, 0o700)
            os.symlink("../real", os.path.join(shared, "link"))
            through = os.path.join(shared, "link", "dest-shared")
            # Sticky or not: a user who can add entries could plant a hard link to a root-owned link.
            for mode in (0o777, 0o1777, 0o770, 0o720, 0o702):
                os.chmod(shared, mode)
                self.assert_refused("unsafe_destination", self.stage, through)
            self.assertFalse(os.path.exists(os.path.join(real, "dest-shared")))
            os.chmod(shared, 0o755)
            self.stage(through)
            os.chmod(shared, 0o700)

    def test_a_system_link_in_another_owners_directory_is_refused(self) -> None:
        root = os.path.realpath(self.scratch())
        os.mkdir(os.path.join(root, "real"), 0o700)
        os.symlink("real", os.path.join(root, "link"))
        real_stat = os.stat

        def root_owned_link(path, *args, **kwargs):
            info = real_stat(path, *args, **kwargs)
            if path == "link" and kwargs.get("follow_symlinks") is False:
                fields = list(info)
                fields[stat.ST_UID] = 0
                return os.stat_result(fields)
            return info

        # Even a root-owned link is refused when its directory belongs to someone else.
        with patch.object(delivery.os, "stat", root_owned_link):
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                self.assertEqual(os.stat("link", dir_fd=fd, follow_symlinks=False).st_uid, 0)
                self.assertIsNone(delivery._system_symlink_target(fd, "link"))
            finally:
                os.close(fd)
            self.assert_refused("unsafe_destination", self.stage, os.path.join(root, "link", "dest"))


if __name__ == "__main__":
    unittest.main()
