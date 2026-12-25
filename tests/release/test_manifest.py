import copy
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from release import build as b


SCHEMA = json.loads((b.ROOT / "release/manifest.schema.json").read_bytes())
CASES = json.loads(Path(__file__).with_name("manifest-cases.json").read_bytes())
MANIFEST = json.loads((b.ROOT / "release/manifest.json").read_bytes())
CATALOG = json.loads((b.ROOT / "external/sources.json").read_bytes())


class ManifestTests(unittest.TestCase):
    def test_executable_exception_is_versioned_and_scoped(self):
        manifest = copy.deepcopy(MANIFEST)
        component = next(item for item in manifest["components"] if item["id"] == "babysit-pr")
        executable = next(file for file in component["files"] if file["path"] == "scripts/pr-wait")
        self.assertEqual(executable["mode"], "0700")
        manifest["schema"] = 1
        with self.assertRaises(b.Invalid):
            b.validate_manifest(manifest, SCHEMA)
        executable["mode"] = "0600"
        b.validate_manifest(manifest, SCHEMA)
        manifest["schema"] = 2
        with self.assertRaises(b.Invalid):
            b.validate_manifest(manifest, SCHEMA)
        executable["mode"] = "0700"
        manifest["sources"][0]["distribution"] = "external"
        with self.assertRaisesRegex(b.Invalid, "repacked source"):
            b.validate_manifest(manifest, SCHEMA)

    def test_strict_json(self):
        for raw in [*(v.encode() for v in CASES["invalidJson"]),
                    br'{"x":{"id":1,"\u0069d":2}}', br'{"__proto__":{}}',
                    b"\xef\xbb\xbf{}", b'"\xff"', br'"\ud800"', br'{"\ud800":1}',
                    b"Infinity", b"2.0", b"1" * (b.MAX_JSON + 1)]:
            with self.subTest(raw=raw[:64]), self.assertRaises(b.Invalid):
                b.load_json(raw, "test")

    def test_schema_examples_and_unknown_or_missing_fields(self):
        example = CASES["valid"]
        b.validate_manifest(example, SCHEMA)
        b.validate_manifest(MANIFEST, SCHEMA)
        for obj_path in [(), ("profile",), ("sources", 0), ("components", 0),
                         ("components", 0, "files", 0), ("components", 0, "requires", 0)]:
            for unknown in (True, False):
                data = copy.deepcopy(example)
                data["components"][0]["requires"] = [{"id": "demo", "version": "1.0.0"}]
                obj = data
                for field in obj_path:
                    obj = obj[field]
                if unknown:
                    obj["extra"] = True
                else:
                    obj.pop(next(iter(obj)))
                with self.subTest(obj_path=obj_path, unknown=unknown), self.assertRaisesRegex(b.Invalid, "schema"):
                    b.validate_manifest(data, SCHEMA)

    def test_schema_and_source_constraints(self):
        cases = [
            (("schema",), 3), (("minNode",), "20.18.9"), (("minNode",), ">=20.19.0"),
            (("release",), "^1.0.0"), (("release",), "1.0.0-01"),
            (("profile", "roles"), [{}]), (("profile", "roles"), ["r", "r"]),
            (("components", 0, "validator"), "sh -c echo"),
            (("components", 0, "files", 0, "mode"), "0755"),
            (("components", 0, "files", 0, "slot"), "skills"),
            (("components", 0, "files", 0, "bytes"), b.MAX_FILE + 1),
            (("sources", 0, "bytes"), None), (("sources", 0, "sha256"), None),
        ]
        for field in ("origin", "url"):
            cases += [(("sources", 0, field), value) for value in [
                "bad", "http://example.invalid", "file:///tmp/x", "https://u:p@example.invalid",
                "https://127.0.0.1", "https://[::1]", "https://foo.local", "https://0x7f000001",
                "https://127.0x1", "https://0x7f.0x0.0x0.0x1", "https://127.0.0.0x1",
                "https://169.254.0xa9fe", "https://example.com..", "https://example.com:0",
            ]]
        for path, value in cases:
            data = copy.deepcopy(CASES["valid"])
            node = data
            for key in path[:-1]:
                node = node[key]
            node[path[-1]] = value
            with self.subTest(path=path, value=value), self.assertRaises(b.Invalid):
                b.validate_manifest(data, SCHEMA)

    def test_skill_and_validator_semantics(self):
        data = copy.deepcopy(CASES["valid"])
        component = data["components"][0]
        component["validator"] = "architecture-patterns"
        with self.assertRaisesRegex(b.Invalid, "unexpected validator"):
            b.validate_manifest(data, SCHEMA)
        component.update(validator=None, kind="skill")
        component["files"][0]["slot"] = "skills"
        data["profile"]["templates"] = []
        with self.assertRaisesRegex(b.Invalid, "missing SKILL.md"):
            b.validate_manifest(data, SCHEMA)

    def test_manifest_budgets(self):
        for limit in ("MAX_FILES", "MAX_TOTAL"):
            with self.subTest(limit=limit), patch.object(b, limit, 0), \
                    self.assertRaisesRegex(b.Invalid, "manifest file budget exceeded"):
                b.validate_manifest(CASES["valid"], SCHEMA)

    def test_remote_schema_refs_and_node_minimum(self):
        for key in ("$ref", "$dynamicRef"):
            schema = {**SCHEMA, key: "https://example.invalid/schema"}
            with self.subTest(key=key), self.assertRaisesRegex(b.Invalid, "remote schema reference"):
                b.validate_manifest(CASES["valid"], schema)
        self.assertLess(b.node_version("v20.18.9"), b.MIN_NODE)
        self.assertEqual(b.node_version("v20.19.0"), b.MIN_NODE)
        self.assertGreater(b.node_version("v22.0.0"), b.MIN_NODE)

    def test_graph(self):
        data = copy.deepcopy(CASES["valid"])
        template = data["components"][0]
        for ident, path in (("second", "second.md"), ("third", "third.md")):
            data["components"].append({**template, "id": ident, "files": [{**template["files"][0], "path": path}]})
        first, second, third = data["components"]
        first["requires"] = [{"id": "second", "version": "1.0.0"}]
        second["requires"] = [{"id": "third", "version": "1.0.0"}]
        b.validate_manifest(data, SCHEMA)
        for source, target in [(0, "demo"), (1, "demo"), (2, "demo"), (0, "missing")]:
            changed = copy.deepcopy(data)
            changed["components"][source]["requires"] = [{"id": target, "version": "1.0.0"}]
            with self.subTest(source=source, target=target), self.assertRaises(b.Invalid):
                b.validate_manifest(changed, SCHEMA)
        for changes in [
            lambda d: d["sources"].append(d["sources"][0]),
            lambda d: d["components"].append(d["components"][0]),
            lambda d: d["components"][0]["requires"].append(first["requires"][0]),
            lambda d: d["components"][0]["requires"][0].update(version="1.0.1"),
            lambda d: d["components"][0].update(source="missing"),
            lambda d: d["profile"].update(ci=["demo"]),
            lambda d: d["components"][0]["files"].append(third["files"][0]),
        ]:
            changed = copy.deepcopy(data)
            changes(changed)
            with self.assertRaises(b.Invalid):
                b.validate_manifest(changed, SCHEMA)

    def test_paths_and_collisions(self):
        for path in ["/abs", "//host/share", "C:x", "a\\b", "a\x00b", "a//b", "./a", "a/../b", "x*"]:
            with self.subTest(path=path), self.assertRaises(b.Invalid):
                b.validate_path(path)
        for paths in [["a", "a"], ["a", "a/b"], ["a", "a-b", "a/b"]]:
            with self.assertRaises(b.Invalid):
                b.check_paths(paths)

    def test_all_catalog_entries_and_external_contract(self):
        payload, _, _, _ = b.checked_inputs(b.ROOT)
        self.assertEqual(len(payload), 314)
        self.assertEqual(len(b.validate_release(MANIFEST, CATALOG)), 43)
        self.assertEqual(CATALOG["openrouter-typescript-sdk"]["files"]["references/full-reference.md"]["source"],
                         "SKILL.md")
        self.assertEqual(CATALOG["openrouter-typescript-sdk"]["files"]["SKILL.md"]["local"], "sdk-guide.md")
        obsidian = CATALOG["obsidian-cli"]["files"]["SKILL.md"]
        self.assertNotEqual(obsidian["sha256"], obsidian["resultSha256"])
        for change in [{"local": "guide.md"}, {"source": "../x"}, {"bytes": 0},
                       {"sha256": "z" * 64}, {"resultSha256": "bad"}, {"extra": "x"}]:
            bad = copy.deepcopy(CATALOG)
            bad["obsidian-cli"]["files"]["SKILL.md"].update(change)
            with self.subTest(change=change), self.assertRaises(b.Invalid):
                b.validate_release(MANIFEST, bad)
        for field, value in [("revision", "0" * 40), ("repository", "owner/other")]:
            bad = copy.deepcopy(CATALOG)
            bad["obsidian-cli"][field] = value
            with self.assertRaises(b.Invalid):
                b.validate_release(MANIFEST, bad)
        bad = copy.deepcopy(CATALOG)
        del bad["obsidian-cli"]["files"]["SKILL.md"]["source"]
        with self.assertRaises(b.Invalid):
            b.validate_release(MANIFEST, bad)
