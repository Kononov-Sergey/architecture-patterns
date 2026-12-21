"""Materialize pinned external skills into a new directory without running them."""
import argparse
import hashlib
import json
import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent


def checked(data, spec):
    if len(data) != spec['bytes'] or hashlib.sha256(data).hexdigest() != spec['sha256']:
        raise ValueError('Source length or SHA-256 mismatch')
    return data


def prepare(job):
    name, source, path, spec = job
    if 'local' in spec:
        data = checked((ROOT / spec['local']).read_bytes(), spec)
    else:
        url = (f"https://raw.githubusercontent.com/{source['repository']}/"
               f"{source['revision']}/skills/{name}/{spec['source']}")
        with urlopen(url, timeout=30) as response:
            data = checked(response.read(spec['bytes'] + 1), spec)
    if 'resultSha256' in spec:
        text = data.decode()
        edits = json.loads((ROOT / 'obsidian-edits.json').read_text(encoding='utf-8'))
        # Offsets refer to Unicode characters in the verified, unmodified source.
        for start, end, replacement in reversed(edits):
            text = text[:start] + replacement + text[end:]
        data = text.encode()
        if hashlib.sha256(data).hexdigest() != spec['resultSha256']:
            raise ValueError('Obsidian adaptation mismatch')
    return Path(name) / path, data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--download', action='store_true', required=True)
    dest = parser.parse_args().destination
    if dest.exists() or dest.is_symlink():
        parser.error('Choose a new directory')
    sources = json.loads((ROOT / 'sources.json').read_text(encoding='utf-8'))
    jobs = [(name, src, path, spec) for name, src in sources.items()
            for path, spec in src['files'].items()]
    for name, _, path, _ in jobs:
        if Path(name).name != name or Path(path).is_absolute() or '..' in Path(name, path).parts:
            parser.error('Unsafe output path')
    with ThreadPoolExecutor(max_workers=4) as pool:
        files = list(pool.map(prepare, jobs))
    dest.mkdir(mode=0o700)
    try:
        for relative, data in files:
            file = dest / relative
            file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with file.open('xb') as stream:
                stream.write(data)
            file.chmod(0o600)
    except BaseException:
        shutil.rmtree(dest)
        raise
    print(f'{len(sources)} skills, {len(files)} verified files')


if __name__ == '__main__':
    main()
