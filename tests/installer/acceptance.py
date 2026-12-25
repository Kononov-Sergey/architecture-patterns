"""Offline acceptance of two local archives through npx and a real Linux PTY."""
import ctypes
import errno
import json
import os
import pty
import re
import select
import shutil
import socket
import stat
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch
from pathlib import Path

from release import build


class SeccompArgument(ctypes.Structure):
    _fields_ = [("index", ctypes.c_uint), ("operator", ctypes.c_int),
                ("first", ctypes.c_uint64), ("second", ctypes.c_uint64)]


def deny_ip_sockets():
    # Keep local IPC and netlink available to Node and npm.
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add_array.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                                          ctypes.c_uint, ctypes.POINTER(SeccompArgument)]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    allow, deny, equal = 0x7fff0000, 0x00050000 | errno.EACCES, 4
    context = lib.seccomp_init(allow)
    if not context:
        raise RuntimeError("Cannot initialize the acceptance network filter")
    try:
        syscall = lib.seccomp_syscall_resolve_name(b"socket")
        for family in (socket.AF_INET, socket.AF_INET6):
            argument = SeccompArgument(0, equal, family, 0)
            if lib.seccomp_rule_add_array(context, deny, syscall, 1, ctypes.byref(argument)) != 0:
                raise RuntimeError("Cannot configure the acceptance network filter")
        if lib.seccomp_load(context) != 0:
            raise RuntimeError("Cannot activate the acceptance network filter")
    finally:
        lib.seccomp_release(context)


class Terminal:
    def __init__(self, command, env, cwd, timeout=15):
        self.timeout = timeout
        self.master, slave = pty.openpty()
        self.process = subprocess.Popen(command, env=env, cwd=cwd, stdin=slave, stdout=slave, stderr=slave,
                                        preexec_fn=deny_ip_sockets)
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
        end = time.monotonic() + self.timeout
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
        end = time.monotonic() + self.timeout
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
        shutil.copyfile(build.ROOT / "LICENSE", source / "LICENSE")
        package_path = source / "release/package.json"
        package = json.loads(package_path.read_bytes())
        package["version"] = "0.1.1"
        package_path.write_text(json.dumps(package))
        cls.originals = cls.work / "originals"
        obsidian = cls.originals / "obsidian-cli"
        (obsidian / "references").mkdir(parents=True)
        input_bytes = b"---\nname: obsidian-cli\ndescription: Original\n---\n"
        output_bytes = input_bytes.replace(b"Original", b"Adapted description")
        (obsidian / "SKILL.md").write_bytes(input_bytes)
        (obsidian / "references/command-reference.md").write_bytes(b"# Commands\n")
        (obsidian / "unmanaged.md").write_text("ignored")
        catalog_path = source / "external/sources.json"
        catalog = json.loads(catalog_path.read_bytes())
        manifest_path = source / "release/manifest.json"
        manifest = json.loads(manifest_path.read_bytes())
        manifest["release"] = "0.1.1"
        next(item for item in manifest["sources"] if item["id"] == "k-skills-bundled")["version"] = "0.1.1"
        for item in manifest["components"]:
            item["version"] = "0.1.1"
            for dep in item["requires"]:
                dep["version"] = "0.1.1"
        component = next(entry for entry in manifest["components"] if entry["id"] == "obsidian-cli")
        for file in component["files"]:
            body = (obsidian / file["path"]).read_bytes()
            source_file = catalog["obsidian-cli"]["files"][file["path"]]
            file.update(bytes=len(body), sha256=build.sha(body))
            source_file.update(bytes=file["bytes"], sha256=file["sha256"])
        catalog["obsidian-cli"]["files"]["SKILL.md"]["resultSha256"] = build.sha(output_bytes)
        # Stand-in originals for the two other external skills. No downloads in the PTY.
        for item in manifest["components"]:
            ident = item["id"]
            if ident not in ("openrouter-models", "openrouter-typescript-sdk"):
                continue
            for file in item["files"]:
                spec = catalog[ident]["files"][file["path"]]
                if "local" in spec:
                    continue
                path = cls.originals / ident / file["path"]
                path.parent.mkdir(parents=True, exist_ok=True)
                body = f"---\nname: {ident}\ndescription: Test skill\n---\n".encode()
                path.write_bytes(body)
                for record in (file, spec):
                    record.update(bytes=len(body), sha256=build.sha(body))
                spec.pop("resultSha256", None)
        start = input_bytes.index(b"Original")
        (source / "external/obsidian-edits.json").write_text(json.dumps([[start, start + 8, "Adapted description"]]))
        catalog_path.write_text(json.dumps(catalog))
        manifest_path.write_text(json.dumps(manifest))
        cls.archives = []
        for project, version in ((build.ROOT, "0.1.0"), (source, "0.1.1")):
            out = cls.work / ("preview-" + version)
            with patch.object(build, "RELEASE_VERSION", version):
                if project == source:
                    build.refresh_input_pins(project)
                build.build(project, cache, out)
            archive = out / f"k-skills-{version}.tgz"
            assert build.sha(archive.read_bytes()) == json.loads((out / "release-metadata.json").read_text())["sha256"]
            cls.archives.append(archive)
            if project == source:
                cls.unpacked = cls.work / "unpacked"
                cls.unpacked.mkdir()
                inventory = json.loads((out / "pack-inventory.json").read_bytes())
                build.materialize(cls.unpacked, build.verify_archive(archive.read_bytes(), inventory))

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
                                  capture_output=True, text=True, timeout=20, preexec_fn=deny_ip_sockets)

        receipt = home / ".k-skills/state/receipt.json"
        previous_id = None

        def observe(committed=False):
            nonlocal previous_id
            if not receipt.exists():
                self.assertIsNone(previous_id)
                self.assertFalse(committed)
                return
            record = json.loads(receipt.read_bytes())
            tx_id = record["txId"]
            if committed:
                self.assertNotIn(tx_id, self.seen_transactions)
                self.seen_transactions.add(tx_id)
                previous_id = tx_id
            else:
                self.assertEqual(tx_id, previous_id)
            snapshot = receipt.parent / f"snapshot.{tx_id}.json"
            self.assertEqual(build.sha(snapshot.read_bytes()), record["snapshotHash"])
            self.assertEqual(json.loads(snapshot.read_bytes())["txId"], tx_id)

        def wizard(archive, action, patterns=(), consent=True, downgrade=False, noop=False,
                   arguments=(), after_confirmation=None):
            with Terminal(command(archive, *arguments), env, cwd) as terminal:
                terminal.expect(r"KS Skills \d+\.\d+\.\d+")
                terminal.expect("Действие:")
                if action in (3, 5, 7):
                    terminal.send("4")
                    terminal.expect("Действие:")
                    terminal.send({3: "1", 5: "2", 7: "3"}[action])
                else:
                    terminal.send("2")
                if patterns:
                    client, scope, _ = patterns[0].split(" / ")
                    target = terminal.expect(r"(\d+)\. " + client.capitalize() + " / " + scope)
                    terminal.expect("Номера через пробел")
                    terminal.send(target.group(1).decode())
                    indices = [terminal.expect(r"(\d+)\. " + pattern.split(" / ")[-1]).group(1).decode()
                               for pattern in patterns]
                    terminal.expect("Номера через пробел")
                    terminal.send(" ".join(indices))
                if downgrade:
                    terminal.expect(r"Разрешить понижение версии .*\[y/N\]")
                    terminal.send("y")
                if not noop:
                    terminal.expect(r"Применить этот план\? \[y/N\]")
                    if not consent:
                        terminal.send("d")
                        terminal.expect("создать .*SKILL.md")
                        terminal.expect(r"Применить этот план\? \[y/N\]")
                    if after_confirmation:
                        after_confirmation()
                        terminal.send("y")
                        terminal.expect("Состояние изменилось")
                        terminal.expect(r"Применить этот план\? \[y/N\]")
                    terminal.send("y" if consent else "n")
                code, result = terminal.finish()
            self.assertEqual(code, 0 if consent else 3, result)
            observe(committed=consent and not noop)
            return result

        v2, v3 = self.archives
        self.assertEqual(run(v2, "verify").returncode, 0)
        self.assertEqual(run(v2).returncode, 3)
        self.assertEqual(list(home.iterdir()), [])
        choice = ("codex / user / babysit-pr",)
        first_choice = ("codex / user / architecture-patterns", *choice)
        component = home / ".agents/skills/babysit-pr"
        script = component / "scripts/pr-wait"
        wizard(v2, 1, first_choice, consent=False)
        self.assertEqual(list(home.iterdir()), [])
        wizard(v2, 1, first_choice)
        self.assertEqual(stat.S_IMODE(script.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((component / "SKILL.md").stat().st_mode), 0o600)
        result = subprocess.run([script, "--help"], cwd=cwd, env=env, capture_output=True, check=True,
                                preexec_fn=deny_ip_sockets)
        self.assertIn(b"usage:", result.stdout)
        current_receipt = receipt.read_bytes()
        self.assertIn("Изменений нет", wizard(v2, 1, first_choice, noop=True))
        self.assertEqual(receipt.read_bytes(), current_receipt)
        wizard(v3, 2, choice)
        installed = {entry["id"]: entry["release"] for entry in json.loads(receipt.read_bytes())["entries"]}
        self.assertEqual(installed, {"babysit-pr": "0.1.1", "architecture-patterns": "0.1.0"})
        wizard(v2, 2, choice, downgrade=True)
        wizard(v2, 7)
        installed = {entry["id"]: entry["release"] for entry in json.loads(receipt.read_bytes())["entries"]}
        self.assertEqual(installed, {"babysit-pr": "0.1.1", "architecture-patterns": "0.1.0"})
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
        # Select a consumer alone, then update only a dependency in the next release.
        def check_workflow(version):
            entries = {e["id"]: e for e in json.loads(receipt.read_bytes())["entries"]
                       if e["client"] == "antigravity"}
            for ident in ("using-agent-skills", "full-prepare", "full-send", "preferred-models", "sol-loop"):
                self.assertEqual(entries[ident]["version"], version)
                self.assertTrue(all(dep["version"] == version for dep in entries[ident]["requires"]))
            self.assertEqual(run(v3, "verify").returncode, 0)

        wizard(v2, 1, ("antigravity / user / using-agent-skills",))
        check_workflow("0.1.0")
        wizard(v3, 2, ("antigravity / user / preferred-models",))
        check_workflow("0.1.1")
        wizard(v3, 7)
        check_workflow("0.1.0")

        workspace = home / "workspace"
        workspace.mkdir()

        def move_workspace():
            workspace.rename(home / "old-workspace")
            workspace.mkdir()

        options = ("--workspace", f"cursor={workspace}")
        wizard(v3, 1, ("cursor / workspace / babysit-pr",), arguments=options,
               after_confirmation=move_workspace)
        self.assertEqual(list((home / "old-workspace").iterdir()), [])
        self.assertEqual(run(v3, "verify").returncode, 1)
        self.assertEqual(run(v3, "verify", *options).returncode, 0)
        workspace_script = workspace / ".cursor/skills/babysit-pr/scripts/pr-wait"
        saved_receipt = receipt.read_bytes()
        prior_tx_id = json.loads(saved_receipt)["txId"]
        prior_snapshot = receipt.parent / f"snapshot.{prior_tx_id}.json"
        saved_snapshot = prior_snapshot.read_bytes()
        workspace_script.unlink()
        crash = """
import { buildPlan, discoverClients } from './installer/plan.mjs';
import { loadRelease, prepareSelection } from './installer/release.mjs';
import { withLocks } from './installer/state.mjs';
import { applyPlan, readReceipt } from './installer/transaction.mjs';
const env = process.env;
const home = env.HOME;
const root = process.argv[1];
const scope = 'workspace';
const client = 'cursor';
const clients = await discoverClients(env, [{ client, scope, root }]);
const release = await loadRelease();
const context = { env, home, clients, release, hook: (label) => {
  if (label === 'applied-file') process.kill(process.pid, 'SIGKILL');
}};
await withLocks(home, [root], 'exclusive', async () => {
  const receipt = await readReceipt(context);
  const prepared = await prepareSelection(release, ['babysit-pr']);
  const plan = await buildPlan({ ...context, action: 'restore', receipt, prepared,
    selection: [{ client, scope, id: 'babysit-pr' }] });
  await applyPlan(context, plan, prepared, () => {});
});
"""
        interrupted = subprocess.run(["node", "--input-type=module", "-e", crash, workspace],
                                     cwd=self.unpacked, env=env, capture_output=True,
                                     preexec_fn=deny_ip_sockets, timeout=15)
        self.assertEqual(interrupted.returncode, -9, interrupted.stderr)
        active = home / ".k-skills-journal.json"
        self.assertTrue(active.exists())
        self.assertTrue(workspace_script.exists())
        with Terminal(command(v3), env, cwd) as terminal:
            terminal.expect("Действие:")
            terminal.send("")
            status, details = terminal.finish()
        self.assertEqual(status, 3, details)
        self.assertTrue(active.exists())
        with Terminal(command(v3, *options), env, cwd) as terminal:
            terminal.expect("Действие:")
            terminal.send("")
            terminal.expect(r"Вернуть прежнее состояние\? \[y/N\]")
            terminal.send("y")
            status, details = terminal.finish()
        self.assertEqual(status, 0, details)
        self.assertFalse(active.exists())
        self.assertFalse(workspace_script.exists())
        self.assertEqual(receipt.read_bytes(), saved_receipt)
        self.assertEqual(prior_snapshot.read_bytes(), saved_snapshot)
        observe()
        wizard(v3, 5, ("cursor / workspace / babysit-pr",), arguments=options)

        external = ("codex / user / obsidian-cli",)
        wizard(v3, 1, external, arguments=(*options, "--local-external", str(self.originals)))
        installed_external = home / ".agents/skills/obsidian-cli"
        self.assertIn(b"Adapted description", (installed_external / "SKILL.md").read_bytes())
        self.assertFalse((installed_external / "unmanaged.md").exists())
        previous = receipt.read_bytes()
        wizard(v3, 1, external, arguments=options, noop=True)
        self.assertEqual(receipt.read_bytes(), previous)
        self.assertEqual(run(v3, "verify", *options).returncode, 0)
        self.assertFalse(sentinel.exists())
        entries = json.loads(receipt.read_bytes())["entries"]
        for entry in entries:
            entry["root"] = str(Path(entry["root"]).relative_to(home))
        return entries, [(p.relative_to(home), build.sha(p.read_bytes()), stat.S_IMODE(p.stat().st_mode))
                for p in sorted([*(home / ".agents").rglob("*"), *workspace.rglob("*")]) if p.is_file()]

    def test_default_collection_and_single_rollback(self):
        home = self.work / "all-home"
        home.mkdir()
        bin_dir = self.work / "all-bin"
        bin_dir.mkdir()
        for client in ("codex", "cursor-agent", "agy", "gh", "t3"):
            exe = bin_dir / client
            exe.write_text("#!/bin/sh\ntouch " + str(home / "unexpected-launch") + "\n")
            exe.chmod(0o700)
        env = build.isolated_env(home, self.work / "all-cache")
        env["PATH"] = str(bin_dir) + ":" + env["PATH"]
        env["npm_config_update_notifier"] = "false"
        command = ["npx", "--offline", "--yes", "--ignore-scripts", f"--package={self.archives[1]}", "--", "k-skills"]
        local = [*command, "--local-external", str(self.originals)]
        receipt = home / ".k-skills/state/receipt.json"
        with Terminal(command, env, self.work) as terminal:
            terminal.expect("Установить полный набор · 46")
            terminal.expect("Действие:")
            terminal.send("")
            terminal.expect("Разрешить загрузку внешних материалов")
            terminal.send("")
            self.assertEqual(terminal.finish()[0], 3)
        self.assertEqual(list(home.iterdir()), [])
        with Terminal(local, env, self.work, timeout=90) as terminal:
            terminal.expect("✓ T3 Code")
            terminal.expect("✓ GitHub CLI")
            terminal.expect("Действие:")
            terminal.send("")
            for client in ("Codex", "Cursor", "Antigravity"):
                terminal.expect(client + " / user · 46")
            terminal.expect("Применить этот план")
            terminal.send("y")
            code, output = terminal.finish()
            self.assertEqual(code, 0, output)
        record = receipt.read_bytes()
        self.assertEqual(len(json.loads(record)["entries"]), 3 * 46)
        with Terminal(local, env, self.work, timeout=90) as terminal:
            terminal.expect("Обновить всё")
            terminal.expect("Действие:")
            terminal.send("")
            terminal.expect("Изменений нет")
            self.assertEqual(terminal.finish()[0], 0)
        self.assertEqual(receipt.read_bytes(), record)
        with Terminal(local, env, self.work, timeout=90) as terminal:
            terminal.expect("Действие:")
            terminal.send("4")
            terminal.expect("Откатить последнюю операцию")
            terminal.expect("Действие:")
            terminal.send("3")
            terminal.expect("Применить этот план")
            terminal.send("y")
            code, output = terminal.finish()
            self.assertEqual(code, 0, output)
        self.assertEqual(json.loads(receipt.read_bytes())["entries"], [])
        for folder in (".agents", ".cursor", ".gemini", "unexpected-launch"):
            self.assertFalse((home / folder).exists())

    def test_two_clean_homes_and_archives(self):
        self.seen_transactions = set()
        self.assertEqual(self.exercise("first"), self.exercise("second"))
