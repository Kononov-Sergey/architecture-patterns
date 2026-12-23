"""Offline acceptance of two local archives through npx and a real Linux PTY."""
import errno
import json
import os
import pty
import re
import select
import shutil
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from release import build


class Terminal:
    def __init__(self, command, env, cwd):
        self.master, slave = pty.openpty()
        self.process = subprocess.Popen(command, env=env, cwd=cwd, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        self.buffer = b""

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait()
        os.close(self.master)

    def read(self, end):
        timeout = end - time.monotonic()
        if timeout <= 0 or not select.select([self.master], [], [], timeout)[0]:
            raise AssertionError(self.buffer.decode(errors="replace"))
        try:
            return os.read(self.master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            return b""

    def expect(self, pattern):
        end = time.monotonic() + 15
        expression = re.compile(pattern.encode())
        while not (match := expression.search(self.buffer)):
            block = self.read(end)
            if not block:
                raise AssertionError(self.buffer.decode(errors="replace"))
            self.buffer += block
        self.buffer = self.buffer[match.end():]
        return match

    def send(self, line):
        os.write(self.master, (line + "\n").encode())

    def finish(self):
        end = time.monotonic() + 15
        while block := self.read(end):
            self.buffer += block
        return self.process.wait(timeout=5), self.buffer.decode(errors="replace")


class Archives(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="k-skills-acceptance-")
        cls.addClassCleanup(temp.cleanup)
        cls.work = Path(temp.name)
        cache = Path(os.environ["K_SKILLS_TEST_CACHE"]).resolve()
        source = cls.work / "next-source"
        source.mkdir()
        for directory in ("installer", "release", "skills", "external", "validators"):
            shutil.copytree(build.ROOT / directory, source / directory,
                            ignore=shutil.ignore_patterns("node_modules", "__pycache__"))
        for document in ("package.json", "manifest.json"):
            path = source / "release" / document
            path.write_text(path.read_text().replace("0.0.0-preview.2", "0.0.0-preview.3"))
        build.refresh_input_pins(source)
        cls.archives = []
        for project, version in ((build.ROOT, "2"), (source, "3")):
            out = cls.work / ("preview-" + version)
            build.build(project, cache, out)
            archive = out / f"k-skills-0.0.0-preview.{version}.tgz"
            assert build.sha(archive.read_bytes()) == json.loads((out / "release-metadata.json").read_text())["sha256"]
            cls.archives.append(archive)

    def exercise(self, name):
        home = self.work / name
        home.mkdir()
        cwd = self.work / (name + "-cwd")
        cwd.mkdir()
        bin_dir = self.work / (name + "-bin")
        bin_dir.mkdir()
        control = cwd / "control"
        control.write_text("outside all destinations")
        sentinel = self.work / (name + "-sentinel")
        for client in ("codex", "cursor", "antigravity"):
            executable = bin_dir / client
            executable.write_text(f"#!/bin/sh\ntouch '{sentinel}'\nexit 8\n")
            executable.chmod(0o700)
        env = build.isolated_env(home, self.work / (name + "-cache"))
        env["PATH"] = str(bin_dir) + ":" + env["PATH"]
        env["npm_config_update_notifier"] = "false"

        def command(archive, *args):
            return ["npx", "--offline", "--yes", "--ignore-scripts", f"--package={archive}", "--", "k-skills", *args]

        def run(archive, *args):
            return subprocess.run(command(archive, *args), cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, text=True, timeout=20)

        def wizard(archive, action, patterns=(), consent=True, downgrade=False, noop=False):
            with Terminal(command(archive), env, cwd) as terminal:
                terminal.expect("Действие:")
                terminal.send(str(action))
                if patterns:
                    indices = [terminal.expect(r"(\d+)\. " + pattern).group(1).decode() for pattern in patterns]
                    terminal.expect("Номера через пробел")
                    terminal.send(" ".join(indices))
                if downgrade:
                    terminal.expect(r"Разрешить понижение версии .*\[y/N\]")
                    terminal.send("y")
                if not noop:
                    terminal.expect(r"Применить этот план\? \[y/N\]")
                    terminal.send("y" if consent else "n")
                code, result = terminal.finish()
            self.assertEqual(code, 0 if consent else 3, result)
            return result

        v2, v3 = self.archives
        self.assertEqual(run(v2, "verify").returncode, 0)
        self.assertEqual(run(v2).returncode, 3)
        self.assertEqual(list(home.iterdir()), [])
        choice = ("codex / user / babysit-pr",)
        first_choice = ("codex / user / architecture-patterns", *choice)
        component = home / ".agents/skills/babysit-pr"
        script = component / "scripts/pr-wait"
        receipt = home / ".k-skills/state/receipt.json"
        wizard(v2, 1, first_choice, consent=False)
        self.assertEqual(list(home.iterdir()), [])
        wizard(v2, 1, first_choice)
        self.assertEqual(stat.S_IMODE(script.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((component / "SKILL.md").stat().st_mode), 0o600)
        result = subprocess.run([script, "--help"], cwd=cwd, env=env, capture_output=True, check=True)
        self.assertIn(b"usage:", result.stdout)
        current_receipt = receipt.read_bytes()
        self.assertIn("Изменений нет", wizard(v2, 1, first_choice, noop=True))
        self.assertEqual(receipt.read_bytes(), current_receipt)
        wizard(v3, 2, choice)
        installed = {entry["id"]: entry["release"] for entry in json.loads(receipt.read_bytes())["entries"]}
        self.assertEqual(installed, {"babysit-pr": "0.0.0-preview.3", "architecture-patterns": "0.0.0-preview.2"})
        wizard(v2, 2, choice, downgrade=True)
        wizard(v2, 7)
        installed = {entry["id"]: entry["release"] for entry in json.loads(receipt.read_bytes())["entries"]}
        self.assertEqual(installed, {"babysit-pr": "0.0.0-preview.3", "architecture-patterns": "0.0.0-preview.2"})
        script.unlink()
        self.assertEqual(run(v3, "verify").returncode, 1)
        wizard(v3, 5, choice)
        self.assertEqual(run(v3, "verify").returncode, 0)
        wizard(v3, 7)
        self.assertFalse(script.exists())
        self.assertEqual(run(v3, "verify").returncode, 1)
        wizard(v3, 5, choice)
        wizard(v3, 3, choice)
        self.assertEqual(run(v3, "verify").returncode, 0)
        card = home / ".agents/skills/architecture-patterns/references/notes/duplicate-integrations.md"
        card.unlink()
        self.assertEqual(run(v3, "verify").returncode, 1)
        wizard(v2, 5, ("codex / user / architecture-patterns",))
        self.assertEqual(run(v3, "verify").returncode, 0)
        wizard(v3, 7)
        self.assertFalse(card.exists())
        self.assertEqual(run(v3, "verify").returncode, 1)
        wizard(v2, 5, ("codex / user / architecture-patterns",))
        shutil.rmtree(env["NPM_CONFIG_CACHE"])
        self.assertEqual(run(v3, "verify").returncode, 0)
        self.assertEqual(control.read_text(), "outside all destinations")
        self.assertFalse(sentinel.exists())
        return [(p.relative_to(home), build.sha(p.read_bytes()), stat.S_IMODE(p.stat().st_mode))
                for p in sorted((home / ".agents").rglob("*")) if p.is_file()]

    def test_two_clean_homes_and_archives(self):
        self.assertEqual(self.exercise("first"), self.exercise("second"))
