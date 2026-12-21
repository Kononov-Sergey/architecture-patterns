"""Check the combined catalog without installing or running any skill."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest import TestCase, main

DOWNLOAD = __name__ == "__main__" and "--download" in sys.argv
ROOT = Path(__file__).resolve().parents[1]
SKILLS = ROOT / 'skills'
EXTERNAL = ROOT / 'external'


class Catalog(TestCase):
    def check_name(self, folder):
        text = (folder / 'SKILL.md').read_text(encoding='utf-8')
        header = text.split('---', 2)[1]
        self.assertIn(f'name: {folder.name}', header.splitlines())
        self.assertRegex(header, r'(?m)^description: .+')

    def test_catalog(self):
        bundled = {p.name for p in SKILLS.iterdir() if p.is_dir()}
        sources = json.loads((EXTERNAL / 'sources.json').read_text(encoding='utf-8'))
        self.assertEqual(len(bundled), 43)
        self.assertEqual(set(sources), {'openrouter-models', 'openrouter-typescript-sdk', 'obsidian-cli'})
        self.assertFalse(bundled.intersection(sources))
        for name in bundled:
            self.check_name(SKILLS / name)
        for source in sources.values():
            self.assertRegex(source['revision'], r'^[0-9a-f]{40}$')
            self.assertIn('SKILL.md', source['files'])
            for path, spec in source['files'].items():
                self.assertGreater(spec['bytes'], 0)
                self.assertRegex(spec['sha256'], r'^[0-9a-f]{64}$')
                self.assertFalse(Path(path).is_absolute())
                self.assertNotIn('..', Path(path).parts)

    def test_external(self):
        if not DOWNLOAD:
            self.skipTest('requires --download')
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / 'external'
            cmd = [sys.executable, EXTERNAL / 'prepare.py', '--download', dest]
            subprocess.run(cmd, check=True)
            sources = json.loads((EXTERNAL / 'sources.json').read_text(encoding='utf-8'))
            expected = {dest / name / file for name, src in sources.items() for file in src['files']}
            self.assertEqual({p for p in dest.rglob('*') if p.is_file()}, expected)
            for name in sources:
                self.check_name(dest / name)
            marker = dest / 'obsidian-cli' / 'SKILL.md'
            marker.write_text('local edit')
            self.assertEqual(subprocess.run(cmd, capture_output=True).returncode, 2)
            self.assertEqual(marker.read_text(), 'local edit')


if __name__ == '__main__':
    if DOWNLOAD:
        sys.argv.remove('--download')
    main()
