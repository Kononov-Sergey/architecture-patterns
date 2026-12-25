#!/usr/bin/env python3
"""Build and verify the KS Skills npm release."""
import argparse
import hashlib
import ipaddress
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zlib
from pathlib import Path
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, RefResolver
from jsonschema.exceptions import SchemaError


ROOT = Path(__file__).absolute().parent.parent
MAX_JSON = 2 << 20
MAX_FILE = 1 << 20
MAX_TOTAL = 16 << 20
MAX_FILES = 2000
MAX_TAR = MAX_TOTAL + MAX_FILES * 1023 + 1024
MAX_GZIP = 8 << 20
MIN_NODE = (20, 19, 0)
PART = r"[A-Za-z0-9_][A-Za-z0-9._-]*"
PATH = re.compile(rf"{PART}(?:/{PART})*")
HEX = re.compile(r"[a-f0-9]{64}")
EXTERNAL_IDS = {"obsidian-cli", "openrouter-models", "openrouter-typescript-sdk"}
RELEASE_VERSION = "0.1.0"
MIT_SHA256 = "1d110ca99bac6e70846425a1b3a3921b4dafe4835684c3520291d753424acffc"
AUTHOR_SKILLS = ("architecture-patterns", "backend-arch-brief", "full-prepare", "preferred-models")
LICENSE_NAMES = {"LICENSE", "LICENSE.txt", "LICENSE.MIT", "LICENSE.vitest"}
RELEASE_SCHEMA = 2
RELEASE_MIN_NODE = ".".join(map(str, MIN_NODE))
RELEASE_COUNTS = {"bundled": 43, "bundledFiles": 296, "licenses": 45, "executables": 1, "externalFiles": 16}
RELEASE_REQUIRES = {
    "code-review-and-quality": ["preferred-models", "sol-loop"],
    "full-prepare": ["preferred-models", "ponytail", "interview-me"],
    "full-send": ["preferred-models", "ponytail", "sol-loop", "file-pr", "babysit-pr"],
    "full-stop": ["full-send"],
    "sol-loop": ["preferred-models", "ponytail-review"],
    "using-agent-skills": ["preferred-models", "full-prepare", "full-send"],
}
SOURCE_DEFAULTS = dict.fromkeys(("owner", "license", "url", "bytes", "sha256"))
BUNDLED_SOURCE = {**SOURCE_DEFAULTS, "id": "k-skills-bundled", "origin": None, "revision": None,
                  "distribution": "repack", "update": "release-package"}
EXTERNAL_SOURCE = {**SOURCE_DEFAULTS, "distribution": "external", "update": "pinned-revision", "version": None}
STATIC_FILES = {
    "LICENSE": "LICENSE",
    "release/package.json": "package.json",
    "release/manifest.json": "manifest.json",
    "external/sources.json": "external/sources.json",
    "validators/check.mjs": "validators/check.mjs",
}
RUNTIME_FILES = {
    path: path for path in (
        "external/prepare.mjs", "external/prepare.py", "external/obsidian-edits.json",
        "external/sdk-guide.md", "installer/adapters/index.mjs",
    )
}
STATIC_FILES.update(RUNTIME_FILES)
RUNTIME_PINS = set(STATIC_FILES)
STATIC_FILES.update({f"installer/{name}.mjs": f"installer/{name}.mjs" for name in
                     ("cli", "menu", "release", "state", "plan", "transaction", "verify")})
STATIC_FILES["installer/pins.mjs"] = "installer/pins.mjs"
CLI = "installer/cli.mjs"
PINNED = {*STATIC_FILES, "release/manifest.schema.json", "validators/package.json",
          "validators/package-lock.json"}
SLOTS = {"skill": "skills", "rule": "rules", "ci": "ci", "template": "templates"}
PROFILE_KINDS = {"planning": "rule", "review": "rule", "ci": "ci", "templates": "template"}


class Invalid(ValueError):
    """Contract or integrity failure."""


def require(condition, message):
    if not condition:
        raise Invalid(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n").encode()


def reject_token(_token):
    raise Invalid("non-integer JSON number")


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON key")
        require(key not in {"__proto__", "constructor", "prototype"}, "reserved JSON key")
        result[key] = value
    return result


def check_unicode(value):
    if isinstance(value, str):
        value.encode("utf-8")
    elif isinstance(value, dict):
        for key, child in value.items():
            check_unicode(key)
            check_unicode(child)
    elif isinstance(value, list):
        for child in value:
            check_unicode(child)


def load_json(data, label):
    require(len(data) <= MAX_JSON, f"{label}: JSON size limit")
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object,
                           parse_constant=reject_token, parse_float=reject_token)
        check_unicode(value)
        return value
    except (ValueError, RecursionError) as exc:
        raise Invalid(f"{label}: invalid JSON ({type(exc).__name__})"
                      + (f": {exc}" if isinstance(exc, Invalid) else "")) from exc


def validate_path(path):
    require(isinstance(path, str) and PATH.fullmatch(path), "unsafe relative path")


def check_paths(paths):
    seen = set()
    for path in sorted(paths):
        validate_path(path)
        require(path not in seen, f"duplicate path: {path}")
        parts = path.split("/")
        require(not any("/".join(parts[:i]) in seen for i in range(1, len(parts))),
                f"file/directory collision: {path}")
        seen.add(path)


def refuse_remote(_uri):
    raise Invalid("remote schema reference")


def check_schema_refs(schema):
    if isinstance(schema, dict):
        for key, value in schema.items():
            if key in {"$ref", "$dynamicRef"}:
                require(isinstance(value, str) and value.startswith("#"), "remote schema reference")
            if key == "$id":
                require(isinstance(value, str) and value.startswith("#"), "remote schema identifier")
            check_schema_refs(value)
    elif isinstance(schema, list):
        for value in schema:
            check_schema_refs(value)


def public_https(value):
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
        if not (parsed.scheme == "https" and host and parsed.username is None
                and parsed.password is None and not re.search(r"[\\\x00-\x20\x7f]", value)):
            return False
        if parsed.port == 0:
            return False
        try:
            address = ipaddress.ip_address(host)
            return address.is_global and not address.is_multicast and "%" not in host
        except ValueError:
            labels = host.removesuffix(".").split(".")
            return (len(labels) >= 2 and labels[-1] not in {"local", "localhost", "internal", "lan", "home"}
                    and re.fullmatch(r"(?:[a-z]{2,}|xn--[a-z0-9-]{1,59})", labels[-1])
                    and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                            for label in labels))
    except ValueError:
        return False


def node_version(value):
    match = re.fullmatch(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", value)
    require(match is not None, "invalid Node version")
    return tuple(map(int, match.groups()))


def index(records):
    result = {record["id"]: record for record in records}
    require(len(result) == len(records), "duplicate ID")
    return result


def validate_manifest(manifest, schema):
    check_schema_refs(schema)
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError as exc:
        raise Invalid("invalid manifest schema") from exc
    resolver = RefResolver.from_schema(schema, handlers={"http": refuse_remote, "https": refuse_remote,
                                                         "file": refuse_remote})
    error = next(Draft202012Validator(schema, resolver=resolver).iter_errors(manifest), None)
    if error is not None:
        location = "/".join(map(str, error.absolute_path)) or "<root>"
        raise Invalid(f"manifest schema violation at {location} ({error.validator})")
    require(node_version(manifest["minNode"]) >= MIN_NODE, "Node minimum below 20.19.0")
    sources = index(manifest["sources"])
    components = index(manifest["components"])
    source_paths = {}
    totals = []
    for source in sources.values():
        require((source["bytes"] is None) == (source["sha256"] is None), "incomplete artifact pin")
        for field in ("origin", "url"):
            require(source[field] is None or public_https(source[field]), f"invalid Source.{field}")
    for component in components.values():
        ident = component["id"]
        kind = component["kind"]
        source = component["source"]
        require(source in sources, f"unknown source for {ident}")
        require(component["validator"] is None or (ident == "architecture-patterns" and kind == "skill"),
                f"unexpected validator for {ident}")
        prefix = "" if component["sourceDir"] == "." else component["sourceDir"] + "/"
        paths = []
        for entry in component["files"]:
            paths.append(entry["path"])
            require(entry["slot"] == SLOTS[kind], f"slot does not match kind for {ident}")
            if entry["mode"] == "0700":
                require(sources[source]["distribution"] == "repack",
                        f"executable file requires a repacked source: {ident}")
                require(entry["bytes"] == 24724 and
                        entry["sha256"] == "90393f85b95b78bff1b039744bdfb09dc88ff2b430e1c3df687ee6f449c97214",
                        "unexpected executable payload")
            totals.append(entry["bytes"])
        check_paths(paths)
        require(kind != "skill" or "SKILL.md" in paths, f"missing SKILL.md for {ident}")
        source_paths.setdefault(source, []).extend(prefix + path for path in paths)
        for dependency in index(component["requires"]).values():
            target = components.get(dependency["id"])
            require(target is not None and target["version"] == dependency["version"],
                    f"unresolved dependency for {ident}")
    require(len(totals) <= MAX_FILES and sum(totals) <= MAX_TOTAL, "manifest file budget exceeded")
    for paths in source_paths.values():
        check_paths(paths)
    for field, kind in PROFILE_KINDS.items():
        for ident in manifest["profile"][field]:
            require(ident in components and components[ident]["kind"] == kind,
                    f"invalid profile reference in {field}")
    visiting, done = set(), set()

    def visit(ident):
        require(ident not in visiting, f"dependency cycle at {ident}")
        if ident not in done:
            visiting.add(ident)
            for dependency in components[ident]["requires"]:
                visit(dependency["id"])
            visiting.remove(ident)
            done.add(ident)

    for ident in components:
        visit(ident)


def validate_external(catalog, components, sources):
    require(isinstance(catalog, dict) and set(catalog) == EXTERNAL_IDS
            and set(components) == set(catalog), "unexpected external catalog IDs")
    for ident, spec in catalog.items():
        require(isinstance(spec, dict) and set(spec) == {"repository", "revision", "files"},
                "invalid external descriptor")
        repo, revision, files = spec["repository"], spec["revision"], spec["files"]
        require(isinstance(repo, str) and re.fullmatch(rf"{PART}/{PART}", repo), "invalid repository")
        require(isinstance(revision, str) and re.fullmatch(r"[a-f0-9]{40}", revision), "invalid revision")
        require(isinstance(files, dict) and "SKILL.md" in files, "invalid external files")
        check_paths(files)
        projected = {}
        for path, entry in files.items():
            require(isinstance(entry, dict)
                    and set(entry) <= {"source", "local", "bytes", "sha256", "resultSha256"}
                    and {"bytes", "sha256"} <= set(entry), "invalid external file fields")
            choices = set(entry) & {"source", "local"}
            require(len(choices) == 1, "external file must specify source or local")
            validate_path(entry[next(iter(choices))])
            require(type(entry["bytes"]) is int and 0 < entry["bytes"] <= MAX_FILE,
                    "invalid external file size")
            for key in ("sha256", "resultSha256"):
                if key in entry:
                    require(isinstance(entry[key], str) and HEX.fullmatch(entry[key]),
                            "invalid external file digest")
            projected[path] = (entry["bytes"], entry["sha256"])
        component = components[ident]
        source = sources[component["source"]]
        expected_source = {
            **EXTERNAL_SOURCE, "id": f"external-{ident}", "revision": revision, "origin": f"https://github.com/{repo}",
        }
        require(source == expected_source, f"external source mismatch: {ident}")
        require(projected == {f["path"]: (f["bytes"], f["sha256"]) for f in component["files"]},
                f"external file pins mismatch: {ident}")


def validate_release(manifest, catalog):
    require(manifest["schema"] == RELEASE_SCHEMA and manifest["release"] == RELEASE_VERSION,
            "unexpected release version or manifest schema")
    sources = index(manifest["sources"])
    components = index(manifest["components"])
    bundled_id = BUNDLED_SOURCE["id"]
    require(set(sources) == {bundled_id, *(f"external-{ident}" for ident in EXTERNAL_IDS)},
            "unexpected release source set")
    require(sources[bundled_id] == {**BUNDLED_SOURCE, "version": RELEASE_VERSION},
            "unexpected bundled source metadata")
    require(manifest["minNode"] == RELEASE_MIN_NODE and not any(manifest["profile"].values()),
            "unexpected release profile or minimum Node")
    for ident, entry in components.items():
        require(entry["sourceDir"] == f"skills/{ident}" and entry["kind"] == "skill"
                and entry["version"] == manifest["release"]
                and entry["requires"] == [{"id": dep, "version": RELEASE_VERSION}
                                          for dep in RELEASE_REQUIRES.get(ident, [])]
                and entry["validator"] == ("architecture-patterns" if ident == "architecture-patterns" else None),
                f"unexpected release component: {ident}")
    bundled = {ident: item for ident, item in components.items() if item["source"] == bundled_id}
    external = {ident: item for ident, item in components.items() if ident not in bundled}
    files = [f for component in bundled.values() for f in component["files"]]
    require(len(bundled) == RELEASE_COUNTS["bundled"] and len(files) == RELEASE_COUNTS["bundledFiles"]
            and sum(f["path"] in LICENSE_NAMES for f in files) == RELEASE_COUNTS["licenses"],
            "unexpected bundled release counts")
    require(all(any(f["path"] in LICENSE_NAMES for f in component["files"])
                for component in bundled.values()), "missing bundled license")
    require(sum(entry["mode"] == "0700" for entry in files) == RELEASE_COUNTS["executables"], "expected exactly one executable skill file")
    validate_external(catalog, external, sources)
    require(sum(len(item["files"]) for item in external.values()) == RELEASE_COUNTS["externalFiles"], "unexpected external count")
    return bundled


def regular_file(root, relative, limit):
    validate_path(relative)
    require(stat.S_ISDIR(root.lstat().st_mode), "root must be a real directory")
    path = root
    for part in relative.split("/")[:-1]:
        path /= part
        require(stat.S_ISDIR(path.lstat().st_mode), f"non-directory parent for {relative}")
    path /= relative.split("/")[-1]
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f"not an ordinary file: {relative}")
    require(info.st_size <= limit, f"file size limit: {relative}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"file size limit: {relative}")
    return data


def tree_files(directory):
    require(stat.S_ISDIR(directory.lstat().st_mode), "expected a real directory")
    for item in sorted(directory.iterdir()):
        info = item.lstat()
        validate_path(item.name)
        if stat.S_ISDIR(info.st_mode):
            yield from tree_files(item)
        else:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                    f"not an ordinary file: {item.name}")
            yield item


def verify_bundled_files(root, bundled):
    skills = root / "skills"
    require(stat.S_ISDIR(skills.lstat().st_mode), "skills must be a real directory")
    directories = {item.name for item in skills.iterdir() if item.is_symlink() or item.is_dir()}
    require(directories == set(bundled), "bundled directory set mismatch")
    payload = {}
    for component in bundled.values():
        prefix = component["sourceDir"]
        expected = {f"{prefix}/{entry['path']}": entry for entry in component["files"]}
        actual = {file.relative_to(root).as_posix() for file in tree_files(root / prefix)}
        require(actual == set(expected), f"file set mismatch: {prefix}")
        for path, entry in expected.items():
            data = regular_file(root, path, MAX_FILE)
            require(len(data) == entry["bytes"] and sha(data) == entry["sha256"], f"file pin mismatch: {path}")
            payload[path] = (int(entry["mode"], 8), data)
    return payload


def expected_package(bundled):
    return {
        "name": "k-skills", "version": RELEASE_VERSION, "private": False,
        "license": "MIT",
        "repository": {"type": "git", "url": "git+https://github.com/Kononov-Sergey/k-skills.git"},
        "type": "module", "os": ["linux"], "engines": {"node": ">=20.19.0"},
        "files": [*(path for path in STATIC_FILES.values() if path != "package.json"),
                  *(f"skills/{ident}/" for ident in sorted(bundled))],
        "bin": {"k-skills": CLI},
        "dependencies": {"markdown-it": "15.2.0"}, "bundleDependencies": ["markdown-it"],
    }


def validate_package(package, validator, lock, manifest, bundled):
    expected = expected_package(bundled)
    require(package == expected and package["private"] is False, "unexpected npm package metadata")
    require(isinstance(validator, dict) and validator.get("dependencies") == expected["dependencies"]
            and validator.get("engines") == expected["engines"], "validator metadata mismatch")
    require(isinstance(lock, dict) and lock.get("lockfileVersion") == 3, "invalid npm lock version")
    packages = lock.get("packages")
    require(isinstance(packages, dict) and len(packages) == 8, "invalid lock package set")
    lock_root = packages.get("")
    require(isinstance(lock_root, dict) and lock_root.get("dependencies") == expected["dependencies"],
            "invalid lock root")
    for path, item in packages.items():
        if path:
            require(isinstance(item, dict), "invalid npm locked package")
            version, integrity, resolved = (item.get(key) for key in ("version", "integrity", "resolved"))
            require(re.fullmatch(rf"node_modules/{PART}", path)
                    and isinstance(version, str) and version.strip()
                    and isinstance(integrity, str) and re.fullmatch(r"sha512-[A-Za-z0-9+/]+={0,2}", integrity)
                    and isinstance(resolved, str)
                    and re.fullmatch(r"https://registry\.npmjs\.org/[A-Za-z0-9._/-]+\.tgz", resolved),
                    "non-public or unpinned npm dependency")


def runtime_pins(data):
    pins = {STATIC_FILES[path]: sha(data[path]) for path in sorted(RUNTIME_PINS)}
    exports = {
        "packagePins": pins,
        "expectedPackage": expected_package(()),
        "releaseContract": {
            "schema": RELEASE_SCHEMA, "minNode": RELEASE_MIN_NODE, "counts": RELEASE_COUNTS,
            "bundledSource": BUNDLED_SOURCE, "externalSource": EXTERNAL_SOURCE,
            "externalIds": sorted(EXTERNAL_IDS), "requires": RELEASE_REQUIRES,
        },
        "releaseLicenses": {"sha256": MIT_SHA256, "skills": AUTHOR_SKILLS, "names": sorted(LICENSE_NAMES)},
    }
    return b"".join(f"export const {name} = Object.freeze(".encode()
                    + json_bytes(value).rstrip() + b");\n" for name, value in exports.items())


def refresh_input_pins(root):
    data = {path: regular_file(root, path, MAX_JSON)
            for path in sorted(PINNED - {"installer/pins.mjs"})}
    generated = runtime_pins(data)
    (root / "installer/pins.mjs").write_bytes(generated)
    data["installer/pins.mjs"] = generated
    path = root / "release/inventory.json"
    inventory = load_json(regular_file(root, "release/inventory.json", MAX_JSON), "input inventory")
    inventory["inputs"] = {name: sha(body) for name, body in sorted(data.items())}
    path.write_text(json.dumps(inventory, indent=2) + "\n", encoding="utf-8")


def checked_inputs(root):
    pins = load_json(regular_file(root, "release/inventory.json", MAX_JSON), "input inventory")
    require(isinstance(pins, dict) and set(pins) == {"inputs", "dependencies"}
            and isinstance(pins["inputs"], dict) and set(pins["inputs"]) == PINNED
            and isinstance(pins["dependencies"], str) and HEX.fullmatch(pins["dependencies"]),
            "invalid input inventory")
    data = {}
    for path in sorted(PINNED):
        data[path] = regular_file(root, path, MAX_JSON)
        require(sha(data[path]) == pins["inputs"][path], f"release input pin mismatch: {path}")
    require(data["installer/pins.mjs"] == runtime_pins(data), "generated runtime pins mismatch")
    docs = {path: load_json(body, path) for path, body in data.items() if path.endswith(".json")}
    manifest = docs["release/manifest.json"]
    schema = docs["release/manifest.schema.json"]
    validate_manifest(manifest, schema)
    bundled = validate_release(manifest, docs["external/sources.json"])
    package = docs["release/package.json"]
    lock = docs["validators/package-lock.json"]
    validate_package(package, docs["validators/package.json"], lock, manifest, bundled)
    payload = verify_bundled_files(root, bundled)
    require(sha(data["LICENSE"]) == MIT_SHA256, "unexpected root MIT license")
    for ident in AUTHOR_SKILLS:
        require(payload.get(f"skills/{ident}/LICENSE") == (0o600, data["LICENSE"]),
                f"unexpected MIT license: {ident}")
    payload.update({destination: (0o755 if destination == CLI else 0o644, data[path])
                    for path, destination in STATIC_FILES.items()})
    return payload, package, lock, pins["dependencies"]


def materialize(root, payload):
    for path, (mode, body) in payload.items():
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as stream:
            stream.write(body)
        target.chmod(mode)


def build_inventory(payload):
    require(len(payload) <= MAX_FILES and sum(len(data) for _, data in payload.values()) <= MAX_TOTAL,
            "archive file budget exceeded")
    return [dict(path=f"package/{path}", type="file", mode=f"{mode:04o}", bytes=len(body), sha256=sha(body))
            for path, (mode, body) in sorted(payload.items())]


def isolated_env(home, cache):
    return {
        "PATH": os.environ.get("PATH", os.defpath), "HOME": str(home), "LC_ALL": "C", "TZ": "UTC",
        "NPM_CONFIG_USERCONFIG": str(home / "user.npmrc"),
        "NPM_CONFIG_GLOBALCONFIG": str(home / "global.npmrc"),
        "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org/",
        "NPM_CONFIG_UPDATE_NOTIFIER": "false", "NPM_CONFIG_LOGS_MAX": "0",
        "NPM_CONFIG_CACHE": str(cache),
    }


def run(args, cwd, env):
    return subprocess.run(args, cwd=cwd, env=env, check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True).stdout


def prepare_dependencies(stage, package, lock, env, offline):
    project = {**lock, "name": package["name"], "version": package["version"]}
    project["packages"] = {**lock["packages"], "": {
        **lock["packages"][""], "name": package["name"], "version": package["version"],
        "bundleDependencies": package["bundleDependencies"],
    }}
    projected_lock = stage / "package-lock.json"
    projected_lock.write_bytes(json_bytes(project))
    args = ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-bin-links"]
    run([*args, "--offline"] if offline else args, stage, env)
    hidden = "node_modules/.package-lock.json"
    installed = load_json((stage / hidden).read_bytes(), "npm installed lock")["packages"]
    expected = {path: entry for path, entry in lock["packages"].items() if path}
    require(set(installed) == set(expected), "installed npm dependency set mismatch")
    for path, entry in expected.items():
        require(all(installed[path].get(key) == entry[key] for key in ("version", "resolved", "integrity")),
                f"installed npm lock mismatch: {path}")
    (stage / hidden).unlink()
    projected_lock.unlink()
    return dependency_payload(stage)


def dependency_payload(stage):
    dependencies = {}
    for entry in tree_files(stage / "node_modules"):
        relative = entry.relative_to(stage).as_posix()
        dependencies[relative] = (0o644, regular_file(stage, relative, MAX_FILE))
        entry.chmod(0o644)
    return dependencies


def verify_dependency_payload(dependencies, expected):
    require(len(dependencies) == 105 and sha(json_bytes(build_inventory(dependencies))) == expected,
            "npm dependency byte inventory mismatch")


def verify_stage(stage, payload):
    actual = {entry.relative_to(stage).as_posix() for entry in tree_files(stage)}
    require(actual == set(payload), "staging file set mismatch")
    for path, (mode, body) in payload.items():
        require(stat.S_IMODE((stage / path).lstat().st_mode) == mode
                and regular_file(stage, path, MAX_JSON) == body, f"staging file mismatch: {path}")


def verify_archive(archive, inventory, max_tar=MAX_TAR):
    require(len(archive) <= MAX_GZIP, "compressed archive size limit")
    inflater = zlib.decompressobj(wbits=31)
    try:
        tar = inflater.decompress(archive, max_tar + 1)
    except zlib.error as exc:
        raise Invalid("invalid gzip stream") from exc
    require(len(tar) <= max_tar, "tar expansion limit")
    require(inflater.eof and not inflater.unused_data and not inflater.unconsumed_tail,
            "incomplete gzip stream or trailing gzip data")
    expected = {item["path"]: item for item in inventory}
    payload = {}
    offset = 0
    while offset + 512 <= len(tar):
        header = tar[offset:offset + 512]
        if header == bytes(512):
            require(tar[offset:] == bytes(1024), "invalid tar terminator or trailing tar data")
            require(not expected, "missing archive entries")
            return payload
        require(header[156:157] == b"0", "unsupported tar entry type")
        require(header[257:265] == b"ustar\x0000", "unsupported tar header format")
        name, sep, suffix = header[:100].partition(b"\x00")
        require(sep and not any(suffix) and not any(header[345:500]), "hidden tar name or prefix")
        require(not any(header[157:257]), "unexpected tar link target")
        require(name.isascii(), "non-ASCII archive name")
        path = name.decode("ascii")
        validate_path(path)
        require(path.startswith("package/"), "bad package prefix")
        try:
            member = tarfile.TarInfo.frombuf(header, "ascii", "strict")
        except tarfile.HeaderError as exc:
            raise Invalid("invalid tar header checksum or fields") from exc
        relative = path.removeprefix("package/")
        require(relative not in payload, f"duplicate archive entry: {path}")
        item = expected.pop(path, None)
        require(item is not None, f"unexpected archive entry: {path}")
        require(member.size == item["bytes"], f"archive size mismatch: {path}")
        require(f"{member.mode:04o}" == item["mode"], f"archive mode mismatch: {path}")
        start = offset + 512
        end = start + member.size
        offset = (end + 511) // 512 * 512
        require(offset <= len(tar), "truncated archive entry")
        require(not any(tar[end:offset]), f"nonzero tar padding: {path}")
        body = tar[start:end]
        require(sha(body) == item["sha256"], f"archive digest mismatch: {path}")
        payload[relative] = (member.mode, body)
    raise Invalid("missing tar terminator")


def verify_validator(payload, directory, env):
    directory.mkdir()
    materialize(directory, payload)
    run(["node", "--no-global-search-paths", "--input-type=module", "-e",
         "import { loadRelease } from './installer/release.mjs';"
         "import { verifyBundledMarkup } from './installer/verify.mjs';"
         "const problems = await verifyBundledMarkup(await loadRelease());"
         "if (problems.length) throw new Error(problems.join('\\n'));"], directory, env)
    run(["node", "--no-global-search-paths", "validators/check.mjs",
         "--root", "skills/architecture-patterns"], directory, env)


def build(root, cache, out=None):
    root_real = root.resolve()
    cache = cache.resolve()
    require(not cache.is_relative_to(root_real), "cache must be outside the checkout")
    if out is not None:
        out = out.parent.resolve() / out.name
        require(not out.exists() and not out.is_symlink() and not out.is_relative_to(root_real),
                "output must be a new directory outside the checkout")
        require(cache.is_dir(), "prepared npm cache is unavailable")
    payload, package, lock, dependencies_pin = checked_inputs(root)
    with tempfile.TemporaryDirectory(prefix="k-skills-") as work:
        temp = Path(work)
        stage, home, packed = (temp / name for name in ("stage", "home", "packed"))
        for directory in (stage, home, packed):
            directory.mkdir(mode=0o700)
        env = isolated_env(home, cache)
        actual_node = node_version(run(["node", "--version"], home, env).strip())
        require(actual_node >= MIN_NODE, "Node must be at least 20.19.0")
        materialize(stage, payload)
        dependencies = prepare_dependencies(stage, package, lock, env, offline=out is not None)
        verify_dependency_payload(dependencies, dependencies_pin)
        if out is None:
            return
        payload.update(dependencies)
        inventory = build_inventory(payload)
        verify_stage(stage, payload)
        run(["npm", "pack", "--offline", "--ignore-scripts", "--json",
             "--pack-destination", str(packed)], stage, env)
        filename = f"{package['name']}-{package['version']}.tgz"
        archive = regular_file(packed, filename, MAX_GZIP)
        verified = verify_archive(archive, inventory)
        verify_validator(verified, temp / "unpacked", env)
        inventory_data = json_bytes(inventory)
        metadata = dict(archive=filename, sha256=sha(archive), inventorySha256=sha(inventory_data))
        out.mkdir(mode=0o700)
        try:
            materialize(out, {filename: (0o600, archive),
                              "pack-inventory.json": (0o600, inventory_data),
                              "release-metadata.json": (0o600, json_bytes(metadata))})
        except BaseException:
            shutil.rmtree(out)
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--check", action="store_true")
    action.add_argument("--refresh-input-pins", action="store_true")
    action.add_argument("--prime-cache", type=Path)
    action.add_argument("--out", type=Path)
    parser.add_argument("--cache", type=Path)
    args = parser.parse_args()
    if bool(args.out) != bool(args.cache):
        parser.error("--out and --cache must be supplied together")
    try:
        if args.check:
            checked_inputs(ROOT)
        elif args.refresh_input_pins:
            refresh_input_pins(ROOT)
        elif args.prime_cache:
            build(ROOT, args.prime_cache)
        else:
            build(ROOT, args.cache, args.out)
    except Invalid as exc:
        print(f"release: {exc}", file=sys.stderr)
        return 2 if str(exc) == "prepared npm cache is unavailable" else 1
    except subprocess.CalledProcessError as exc:
        # npm details may include local cache paths; report only the failing command.
        print(f"release: {' '.join(exc.cmd[:2])} failed (exit {exc.returncode})", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"release: {exc}", file=sys.stderr)
        return 2
    print("OK KS Skills release")
    return 0


if __name__ == "__main__":
    sys.exit(main())
