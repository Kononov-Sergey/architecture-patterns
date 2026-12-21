"""Materialize pinned external skills into a new directory without running them."""
import argparse
import subprocess
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--download', action='store_true', required=True)
    dest = parser.parse_args().destination
    if dest.exists() or dest.is_symlink():
        parser.error('Choose a new directory')
    script = Path(__file__).resolve().with_name('prepare.mjs')
    try:
        result = subprocess.run(['node', script, '--download', dest], check=False)
    except FileNotFoundError:
        parser.error('Node.js >=20.19.0 is required')
    raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
