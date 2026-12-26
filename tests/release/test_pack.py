import base64
import copy
import gzip
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from release import build as b


def copy_inputs(destination):
    shutil.copyfile(b.ROOT / "LICENSE", destination / "LICENSE")
    for path in ["skills", "release", "external", "validators", "installer"]:
        shutil.copytree(b.ROOT / path, destination / path,
                        ignore=shutil.ignore_patterns("node_modules", "__pycache__"))


class PackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cache = os.getenv("KS_KIT_TEST_CACHE")
        if not cache:
            raise RuntimeError("Set KS_KIT_TEST_CACHE to a prepared preview cache")
        cls.cache = Path(cache).resolve()
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.work = Path(cls.temp.name)
        cls.output = cls.work / "preview"
        b.build(b.ROOT, cls.cache, cls.output)
        cls.metadata = json.loads((cls.output / "release-metadata.json").read_bytes())
        cls.archive = (cls.output / cls.metadata["archive"]).read_bytes()
        cls.inventory = json.loads((cls.output / "pack-inventory.json").read_bytes())
        cls.payload = b.verify_archive(cls.archive, cls.inventory)

    def test_inventory_and_reproducibility(self):
        self.assertEqual(len(self.inventory), 419)
        self.assertEqual(self.metadata["sha256"], b.sha(self.archive))
        self.assertEqual(self.metadata["inventorySha256"],
                         b.sha((self.output / "pack-inventory.json").read_bytes()))
        self.assertEqual(sum(name.startswith("skills/") for name in self.payload), 296)
        self.assertEqual(sorted(name for name in self.payload if not name.startswith(("skills/", "node_modules/"))),
                         sorted(b.STATIC_FILES.values()))
        self.assertEqual(self.payload["external/sources.json"][1], (b.ROOT / "external/sources.json").read_bytes())
        self.assertIs(json.loads(self.payload["package.json"][1])["private"], False)
        special = {"skills/babysit-pr/scripts/pr-wait": 0o700, b.CLI: 0o755}
        self.assertTrue(all(mode == special.get(name, 0o600 if name.startswith("skills/") else 0o644)
                            for name, (mode, _) in self.payload.items()))
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            root = Path(tmp) / "copy"
            root.mkdir()
            copy_inputs(root)
            for name in (".env", ".npmrc", ".agents", "README.md", "SKILL.md"):
                (root / name).write_text("private sentinel")
            for path in root.rglob("*"):
                os.utime(path, (1, 1))
            output = Path(tmp) / "again"
            cache = Path(tmp) / "cache"
            shutil.copytree(self.cache / "_cacache", cache / "_cacache")
            home = Path(tmp) / "untrusted-home"
            home.mkdir()
            (home / ".npmrc").write_text("registry=https://private.invalid/")
            old_mask = os.umask(0o077)
            old_cwd = Path.cwd()
            try:
                os.chdir(home)
                with patch.dict(os.environ, {"HOME": str(home), "NPM_CONFIG_OFFLINE": "false"}):
                    b.build(root, cache, output)
            finally:
                os.chdir(old_cwd)
                os.umask(old_mask)
            for path in self.output.iterdir():
                self.assertEqual(path.read_bytes(), (output / path.name).read_bytes(), path.name)
            with self.assertRaisesRegex(b.Invalid, "new directory"):
                b.build(root, cache, output)
            self.assertEqual((output / self.metadata["archive"]).read_bytes(), self.archive)

    def test_audit_rejects_bad_tar_and_gzip(self):
        tar = gzip.decompress(self.archive)
        first = tarfile.TarInfo.frombuf(tar[:512], "ascii", "strict")
        first_end = (512 + first.size + 511) // 512 * 512
        first_record = tar[:first_end]
        eof = tar[-1024:]
        body = tar[:-1024]
        cases = [
            (tar[first_end:], "missing archive entries"),
            (body + first_record + eof, "duplicate archive entry"),
            (body + tarfile.TarInfo("package/extra").tobuf(tarfile.USTAR_FORMAT) + eof, "unexpected archive entry"),
            (body + eof + first_record, "trailing tar data"),
            (tar[:-1], "terminator"),
        ]
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE, tarfile.BLKTYPE,
                     tarfile.FIFOTYPE, tarfile.DIRTYPE, tarfile.XHDTYPE, tarfile.GNUTYPE_LONGNAME,
                     tarfile.GNUTYPE_LONGLINK):
            item = tarfile.TarInfo("package/unexpected")
            item.type = kind
            cases.append((body + item.tobuf(tarfile.USTAR_FORMAT) + eof, "unsupported tar entry type"))
        item = tarfile.TarInfo("package/../outside")
        cases.append((item.tobuf(tarfile.USTAR_FORMAT) + tar[512:], "unsafe relative path"))
        for byte, reason in [(148, "checksum"), (99, "hidden tar name"), (345, "hidden tar name")]:
            changed = bytearray(tar)
            changed[byte] = ord("x")
            if byte != 148:
                changed[148:156] = b" " * 8
                changed[148:156] = f"{sum(changed[:512]):06o}\0 ".encode("ascii")
            cases.append((changed, reason))
        self.assertNotEqual(first_end, 512 + first.size)
        changed = bytearray(tar)
        changed[first_end - 1] = 1
        cases.append((changed, "nonzero tar padding"))
        offset = 0
        targets = {"package/manifest.json", "package/package.json", "package/validators/check.mjs",
                   "package/skills/babysit-pr/scripts/pr-wait", "package/node_modules/markdown-it/package.json"}
        while offset < len(body):
            item = tarfile.TarInfo.frombuf(tar[offset:offset + 512], "ascii", "strict")
            if item.name in targets:
                targets.remove(item.name)
                changed = bytearray(tar)
                if item.name.endswith("/pr-wait"):
                    item.mode = 0o755
                    changed[offset:offset + 512] = item.tobuf(tarfile.USTAR_FORMAT)
                    reason = "archive mode mismatch"
                else:
                    changed[offset + 512] ^= 1
                    reason = "archive digest mismatch"
                cases.append((changed, reason))
            offset += 512 + (item.size + 511) // 512 * 512
        self.assertFalse(targets)
        for data, reason in cases:
            with self.subTest(reason=reason), self.assertRaisesRegex(b.Invalid, reason):
                b.verify_archive(gzip.compress(data, mtime=0), self.inventory)
        for data in [self.archive[:-1], self.archive + b"x", self.archive + gzip.compress(b"another stream")]:
            with self.assertRaisesRegex(b.Invalid, "gzip"):
                b.verify_archive(data, self.inventory)
        with self.assertRaisesRegex(b.Invalid, "expansion limit"):
            b.verify_archive(self.archive, self.inventory, 512)
        with patch.object(b, "MAX_GZIP", len(self.archive) - 1), \
                self.assertRaisesRegex(b.Invalid, "compressed archive size limit"):
            b.verify_archive(self.archive, self.inventory)

    def test_bundled_input_mutations(self):
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            root = Path(tmp)
            copy_inputs(root)
            external = root / "external/sources.json"
            original = external.read_bytes()
            for changed in [original.replace(b"d7065a", b"e7065a"), original.replace(b'"resultSha256":', b'"other":')]:
                external.write_bytes(changed)
                with self.assertRaisesRegex(b.Invalid, "input pin mismatch"):
                    b.checked_inputs(root)
            external.write_bytes(original)
            descriptor = root / "release/manifest.json"
            original = descriptor.read_bytes()
            descriptor.write_bytes(original.replace(b'"id": "babysit-pr"', b'"id": "different-id"'))
            with self.assertRaisesRegex(b.Invalid, "input pin mismatch"):
                b.checked_inputs(root)
            descriptor.write_bytes(original)
            skill = root / "skills/babysit-pr/SKILL.md"
            saved = skill.read_bytes()
            skill.write_bytes(saved + b"\n")
            with self.assertRaisesRegex(b.Invalid, "file pin mismatch"):
                b.checked_inputs(root)
            skill.unlink()
            marker = root / ".private"
            marker.write_bytes(saved)
            for add in [lambda: skill.symlink_to(marker), lambda: os.link(marker, skill), lambda: os.mkfifo(skill)]:
                add()
                with self.assertRaisesRegex(b.Invalid, "not an ordinary file"):
                    b.checked_inputs(root)
                skill.unlink()
            skill.write_bytes(saved)
            self.assertEqual(marker.read_bytes(), saved)
            license_file = root / "skills/babysit-pr/LICENSE"
            original_license = license_file.read_bytes()
            license_file.unlink()
            with self.assertRaisesRegex(b.Invalid, "file set mismatch"):
                b.checked_inputs(root)
            license_file.write_bytes(original_license)
            extra = root / "skills/babysit-pr/private-note"
            extra.write_text("private")
            with self.assertRaisesRegex(b.Invalid, "file set mismatch"):
                b.checked_inputs(root)
            extra.unlink()
            extra_directory = root / "skills/additional-skill"
            extra_directory.mkdir()
            with self.assertRaisesRegex(b.Invalid, "bundled directory set mismatch"):
                b.checked_inputs(root)
            extra_directory.rmdir()
            directory = skill.parent
            moved = root / "moved"
            directory.rename(moved)
            directory.symlink_to(moved)
            with self.assertRaisesRegex(b.Invalid, "real directory"):
                b.checked_inputs(root)
            with self.assertRaisesRegex(b.Invalid, "non-directory parent"):
                b.regular_file(root, "skills/babysit-pr/SKILL.md", b.MAX_FILE)
            symlink_root = root / "root-link"
            symlink_root.symlink_to(root)
            with self.assertRaisesRegex(b.Invalid, "root must be a real directory"):
                b.checked_inputs(symlink_root)

    def test_lock_dependency_drift_and_empty_cache(self):
        payload, package, lock, expected = b.checked_inputs(b.ROOT)
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            stage = Path(tmp)
            b.materialize(stage, payload)
            env = b.isolated_env(stage, self.cache)
            dependencies = b.prepare_dependencies(stage, package, lock, env, offline=True)
            b.verify_dependency_payload(dependencies, expected)
            self.assertFalse((stage / "package-lock.json").exists())
            self.assertFalse((stage / "node_modules/.package-lock.json").exists())
            file = stage / "node_modules/entities/package.json"
            original = file.read_bytes()
            file.write_bytes(original + b" ")
            with self.assertRaisesRegex(b.Invalid, "dependency byte inventory mismatch"):
                b.verify_dependency_payload(b.dependency_payload(stage), expected)
            file.write_bytes(original)
            (file.parent / "extra").write_text("extra")
            with self.assertRaisesRegex(b.Invalid, "dependency byte inventory mismatch"):
                b.verify_dependency_payload(b.dependency_payload(stage), expected)
            out = stage / "out"
            with self.assertRaisesRegex(b.Invalid, "cache is unavailable"):
                b.build(b.ROOT, stage / "missing", out)
            empty = stage / "cache"
            empty.mkdir()
            with self.assertRaises(subprocess.CalledProcessError):
                b.build(b.ROOT, empty, out)
            self.assertFalse(out.exists())
            damaged = stage / "damaged-cache"
            shutil.copytree(self.cache / "_cacache", damaged / "_cacache")
            digest = lock["packages"]["node_modules/markdown-it"]["integrity"].split("-", 1)[1]
            key = base64.b64decode(digest).hex()
            cached = damaged / "_cacache/content-v2/sha512" / key[:2] / key[2:4] / key[4:]
            cached.write_bytes(b"bad cached dependency")
            with self.assertRaises(subprocess.CalledProcessError):
                b.build(b.ROOT, damaged, out)
            self.assertFalse(out.exists())

    def test_metadata_rejected_after_refreshing_pins(self):
        def change_version(root, version):
            package_path = root / "release/package.json"
            package = json.loads(package_path.read_bytes())
            package["version"] = version
            package_path.write_text(json.dumps(package))
            with_manifest(root, lambda data: set_version(data, version))

        def set_version(data, version):
            data["release"] = version
            data["sources"][0]["version"] = version
            for component in data["components"]:
                component["version"] = version
                for dep in component["requires"]:
                    dep["version"] = version

        def with_manifest(root, edit):
            path = root / "release/manifest.json"
            data = json.loads(path.read_bytes())
            edit(data)
            path.write_text(json.dumps(data))

        def change_licenses(root):
            body = (root / "LICENSE").read_bytes() + b"Different license terms."
            (root / "LICENSE").write_bytes(body)

            def update(data):
                for component in data["components"]:
                    if component["id"] in b.AUTHOR_SKILLS:
                        (root / component["sourceDir"] / "LICENSE").write_bytes(body)
                        file = next(item for item in component["files"] if item["path"] == "LICENSE")
                        file.update(bytes=len(body), sha256=b.sha(body))

            with_manifest(root, update)

        def move_license(root):
            def update(data):
                components = b.index(data["components"])
                source = components["codebase-design"]
                target = components["backend-arch-brief"]
                file = next(item for item in source["files"] if item["path"] == "LICENSE")
                source["files"].remove(file)
                (root / source["sourceDir"] / "LICENSE").rename(root / target["sourceDir"] / "LICENSE.txt")
                target["files"].append({**file, "path": "LICENSE.txt"})

            with_manifest(root, update)

        def edit_json(root, name, mutate):
            path = root / name
            data = json.loads(path.read_bytes())
            mutate(data)
            path.write_text(json.dumps(data))

        cases = [
            ("valid", lambda root: None, None, None),
            ("old package name", lambda root: edit_json(root, "release/package.json",
                                                        lambda data: data.update(name="k-skills")),
             "npm package metadata", "Package metadata"),
            ("old bin name", lambda root: edit_json(root, "release/package.json",
                                                    lambda data: data.update(bin={"k-skills": b.CLI})),
             "npm package metadata", "Package metadata"),
            ("old repository", lambda root: edit_json(
                root, "release/package.json",
                lambda data: data.update(repository={"type": "git", "url": "git+https://github.com/Kononov-Sergey/k-skills.git"})),
             "npm package metadata", "Package metadata"),
            ("private", lambda root: edit_json(root, "release/package.json", lambda data: data.update(private=0)),
             "npm package metadata", "Package metadata"),
            ("license metadata", lambda root: edit_json(root, "release/package.json",
                                                        lambda data: data.update(license="Apache-2.0")),
             "npm package metadata", "Package metadata"),
            ("different stable version", lambda root: change_version(root, "0.1.2"),
             "release version", "profile or version"),
            ("prerelease", lambda root: change_version(root, "0.1.1-rc.1"), "release version", "profile or version"),
            ("source URL", lambda root: with_manifest(root, lambda data:
                                                       data["sources"][0].update(url="https://example.com")),
             "bundled source", "bundled source"),
            ("synchronized license replacement", change_licenses, "root MIT license", "root MIT license"),
            ("license coverage", move_license, "missing bundled license", "missing license"),
            ("external descriptor", lambda root: edit_json(root, "external/sources.json", lambda data:
                data["obsidian-cli"]["files"]["SKILL.md"].update(local="sdk-guide.md")),
             "source or local", "Unexpected or missing fields"),
        ]
        for name, mutate, build_error, runtime_error in cases:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                copy_inputs(root)
                mutate(root)
                b.refresh_input_pins(root)
                if build_error:
                    with self.assertRaisesRegex(b.Invalid, build_error):
                        b.checked_inputs(root)
                else:
                    b.checked_inputs(root)
                result = subprocess.run(
                    ["node", "--input-type=module", "-e",
                     "import { loadRelease } from './installer/release.mjs'; await loadRelease();"],
                    cwd=root, capture_output=True, text=True, timeout=15,
                )
                if runtime_error:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(runtime_error, result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)

    def test_package_metadata_mutations(self):
        manifest = json.loads((b.ROOT / "release/manifest.json").read_bytes())
        sources = json.loads((b.ROOT / "external/sources.json").read_bytes())
        validator = json.loads((b.ROOT / "validators/package.json").read_bytes())
        _, package, lock, _ = b.checked_inputs(b.ROOT)
        bundled = b.validate_release(manifest, sources)
        for extra in [{"private": True}, {"private": 0}, {"bin": "run.mjs"}, {"scripts": {"prepare": "echo bad"}},
                      {"version": "1.0.0"}, {"license": "Apache-2.0"}, {"repository": {"type": "git", "url": "https://example.com/other.git"}}]:
            with self.subTest(extra=extra), self.assertRaisesRegex(b.Invalid, "npm package metadata"):
                b.validate_package({**package, **extra}, validator, lock, manifest, bundled)
        for key, value in [("integrity", ""), ("integrity", None), ("version", None),
                           ("resolved", None), ("resolved", "https://private.invalid/p.tgz")]:
            changed = copy.deepcopy(lock)
            changed["packages"]["node_modules/markdown-it"][key] = value
            with self.subTest(key=key), self.assertRaisesRegex(b.Invalid, "unpinned npm dependency"):
                b.validate_package(package, validator, changed, manifest, bundled)
        changed = copy.deepcopy(lock)
        del changed["packages"]["node_modules/markdown-it"]["version"]
        with self.assertRaisesRegex(b.Invalid, "unpinned npm dependency"):
            b.validate_package(package, validator, changed, manifest, bundled)
        for path in [("packages",), ("packages", ""), ("packages", "", "dependencies")]:
            changed = copy.deepcopy(lock)
            node = changed
            for key in path[:-1]:
                node = node[key]
            del node[path[-1]]
            with self.subTest(path=path), self.assertRaisesRegex(b.Invalid, "invalid lock"):
                b.validate_package(package, validator, changed, manifest, bundled)
        with self.assertRaisesRegex(b.Invalid, "validator metadata mismatch"):
            b.validate_package(package, {}, lock, manifest, bundled)

    def test_stage_rejects_mode_and_byte_changes(self):
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            stage = Path(tmp)
            payload = {"skills/demo/SKILL.md": (0o600, b"demo")}
            b.materialize(stage, payload)
            b.verify_stage(stage, payload)
            path = stage / "skills/demo/SKILL.md"
            path.chmod(0o644)
            with self.assertRaisesRegex(b.Invalid, "staging file mismatch"):
                b.verify_stage(stage, payload)
            path.chmod(0o600)
            path.write_bytes(b"edit")
            with self.assertRaisesRegex(b.Invalid, "staging file mismatch"):
                b.verify_stage(stage, payload)
            with self.assertRaisesRegex(b.Invalid, "file size limit"):
                b.regular_file(stage, "skills/demo/SKILL.md", 3)

    def test_cli_exit_codes_and_paths(self):
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            temp = Path(tmp)
            root = temp / "parent/checkout"
            root.mkdir(parents=True)
            copy_inputs(root)
            alias = temp / "alias"
            alias.symlink_to(root.parent)
            invoked = alias / "checkout/release/build.py"
            out = temp / "preview"
            out_link = temp / "link"
            out_link.symlink_to(out)
            empty = temp / "empty-cache"
            empty.mkdir()
            for args, code, message in [
                (["--check"], 0, "OK ks-kit release"),
                (["--out", out], 2, "--out and --cache must be supplied together"),
                (["--out", out_link, "--cache", self.cache], 1, "new directory"),
                (["--out", alias / "checkout/preview", "--cache", self.cache], 1, "outside the checkout"),
                (["--out", out, "--cache", alias / "checkout"], 1, "cache must be outside"),
                (["--prime-cache", alias / "checkout/cache"], 1, "cache must be outside"),
                (["--out", out, "--cache", temp / "missing"], 2, "prepared npm cache is unavailable"),
                (["--out", out, "--cache", empty], 2, "npm ci failed"),
            ]:
                with self.subTest(args=args):
                    result = subprocess.run([sys.executable, "-B", invoked, *args], cwd=temp,
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, code, result.stderr)
                    self.assertIn(message, result.stdout + result.stderr)
                    if message == "npm ci failed":
                        self.assertNotIn(str(empty), result.stderr)
            self.assertFalse(out.exists())
            self.assertFalse((root / "preview").exists())
            self.assertFalse((root / "cache").exists())


    def test_validator_outside_checkout_without_network(self):
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            package = Path(tmp)
            b.materialize(package, self.payload)
            env = b.isolated_env(package, self.cache)
            for args in ([], ["--root", "skills/architecture-patterns"]):
                result = subprocess.run(
                    ["strace", "-f", "-qq", "-e", "trace=%network", "-e", "inject=socket:error=EACCES",
                     "node", "--no-global-search-paths", "validators/check.mjs", *args],
                    cwd=package, env=env, capture_output=True, text=True, check=True,
                )
                self.assertIn(f"OK {package / 'skills/architecture-patterns'}", result.stdout)
                self.assertEqual(result.stderr, "")
            script = package / "skills/babysit-pr/scripts/pr-wait"
            self.assertEqual(stat.S_IMODE(script.stat().st_mode), 0o700)
            subprocess.run([script, "--help"], cwd=package, env=env, check=True, capture_output=True)
            script.chmod(0o600)
            with self.assertRaises(PermissionError):
                subprocess.run([script, "--help"], cwd=package, env=env, check=True)
            validator = ["node", "--no-global-search-paths", "validators/check.mjs"]
            missing = subprocess.run([*validator, "--root", "missing"], cwd=package, env=env, capture_output=True)
            self.assertEqual(missing.returncode, 2)
            card = package / "skills/architecture-patterns/references/notes/duplicate-integrations.md"
            card.unlink()
            invalid = subprocess.run(validator, cwd=package, env=env, capture_output=True)
            self.assertEqual(invalid.returncode, 1)
            shutil.rmtree(package / "node_modules/markdown-it")
            no_dependency = subprocess.run(validator, cwd=package, env=env, capture_output=True)
            self.assertIn(b"ERR_MODULE_NOT_FOUND", no_dependency.stderr)
