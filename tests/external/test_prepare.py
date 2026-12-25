"""Regression tests at the shared preparer's side-effect boundaries."""
import ast
import errno
import importlib.util
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('external_prepare', ROOT / 'external' / 'prepare.py')
PREPARE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PREPARE)
URL = 'https://raw.githubusercontent.com/example/skills/' + 'a' * 40 + '/skills/demo/SKILL.md'


class PreparationTests(unittest.TestCase):
    def test_openrouter_readme_keeps_links_at_the_pinned_revision(self):
        revision = 'a' * 40
        blob = f'https://github.com/OpenRouterTeam/skills/blob/{revision}'.encode()
        original = b'[install](../../README.md#installing) [migration](../openrouter-agent-migration/README.md)'
        expected = (b'[install](' + blob + b'/README.md#installing) [migration](' +
                    blob + b'/skills/openrouter-agent-migration/README.md)')
        ids = ['openrouter-models', 'openrouter-typescript-sdk']
        skill = b'# Skill'
        catalog = {
            name: {'repository': 'OpenRouterTeam/skills', 'revision': revision, 'files': {
                'README.md': {'source': 'README.md', 'bytes': len(original),
                              'sha256': PREPARE.digest(original), 'resultSha256': PREPARE.digest(expected)},
                'SKILL.md': {'source': 'SKILL.md', 'bytes': len(skill), 'sha256': PREPARE.digest(skill)},
            }} for name in ids
        }
        with tempfile.TemporaryDirectory() as directory, patch.object(PREPARE, 'load_json', return_value=catalog):
            root = Path(directory)
            for name in ids:
                (root / name).mkdir()
                (root / name / 'README.md').write_bytes(original)
                (root / name / 'SKILL.md').write_bytes(skill)
            target = root / 'prepared'
            PREPARE.prepare_external(ids, str(target), localRoot=str(root))
            for name in ids:
                self.assertEqual((target / name / 'README.md').read_bytes(), expected)

    def test_proxy_uses_python_environment_rules_and_no_fallback(self):
        target = ('raw.githubusercontent.com', 443)
        upper = ('127.0.0.1', 12345)
        lower = ('127.0.0.1', 23456)
        proxy = {'HTTPS_PROXY': f'http://{upper[0]}:{upper[1]}'}
        for overrides, expected in [
            ({}, upper),
            ({'https_proxy': f'{lower[0]}:{lower[1]}'}, lower),
            ({'https_proxy': ''}, target),
            ({'NO_PROXY': '*'}, target),
            ({'NO_PROXY': '.githubusercontent.com'}, target),
            ({'NO_PROXY': 'githubusercontent.com'}, target),
            ({'NO_PROXY': 'raw.githubusercontent.com:443'}, upper),
            ({'NO_PROXY': 'notgithubusercontent.com'}, upper),
            ({'NO_PROXY': '*', 'no_proxy': ''}, upper),
        ]:
            with self.subTest(overrides=overrides), patch.dict(os.environ, proxy | overrides, clear=True):
                with patch.object(socket, 'create_connection', side_effect=OSError('unreachable')) as connect:
                    with self.assertRaisesRegex(PREPARE.PreparationError, 'download failed'):
                        PREPARE._fetch_one(URL, 1)
                    self.assertEqual([call.args[0] for call in connect.call_args_list], [expected])
        with patch.dict(os.environ, {'HTTP_PROXY': proxy['HTTPS_PROXY']}, clear=True):
            with patch.object(socket, 'create_connection', side_effect=OSError) as connect:
                with self.assertRaises(PREPARE.PreparationError):
                    PREPARE._fetch_one(URL, 1)
                self.assertEqual([call.args[0] for call in connect.call_args_list], [target])

    def test_invalid_proxy_does_not_connect_or_disclose_credentials(self):
        for proxy in ['https://test:secret@localhost', 'socks5://localhost', 'http://localhost:bad']:
            with self.subTest(proxy=proxy), patch.dict(os.environ, {'HTTPS_PROXY': proxy}, clear=True):
                with patch.object(socket, 'create_connection') as connect:
                    with self.assertRaisesRegex(PREPARE.PreparationError, '^Invalid or unsupported HTTPS proxy$'):
                        PREPARE._fetch_one(URL, 1)
                    connect.assert_not_called()

    def test_worker_timeout_kills_and_reaps_process(self):
        with socket.socket() as proxy:
            proxy.bind(('127.0.0.1', 0))
            proxy.listen()
            proxy.settimeout(4)
            port = proxy.getsockname()[1]
            eof = threading.Event()

            def accept():
                with proxy.accept()[0] as connection:
                    connection.settimeout(4)
                    try:
                        while connection.recv(1024):
                            pass
                    except TimeoutError:
                        return
                    eof.set()

            server = threading.Thread(target=accept, daemon=True)
            server.start()
            jobs = PREPARE.plan_files(PREPARE.load_json('sources.json'), ['obsidian-cli'])
            path, spec, _, _ = jobs[0]
            workers = []
            spawn = subprocess.Popen

            def popen(*args, **kwargs):
                worker = spawn(*args, **kwargs)
                workers.append(worker)
                return worker

            with patch.dict(os.environ, {'HTTPS_PROXY': f'127.0.0.1:{port}'}, clear=True):
                with patch.object(PREPARE, 'DOWNLOAD_SECONDS', 1), patch.object(
                    subprocess, 'Popen', side_effect=popen
                ):
                    with self.assertRaisesRegex(PREPARE.PreparationError, 'timed out'):
                        PREPARE._download(path, spec['bytes'])
            self.assertEqual(len(workers), 1)
            self.assertIsNotNone(workers[0].returncode)
            self.assertTrue(eof.wait(3))
            server.join(timeout=1)

    def test_write_failure_removes_only_created_tree(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            output = base / 'staging'
            marker = base / 'keep'
            marker.write_bytes(b'keep')
            files = [(Path('demo/SKILL.md'), b'one', None), (Path('demo/notes.md'), b'two', None)]
            original = os.open

            def fail_second(path, *args, **kwargs):
                if Path(path) == output / 'demo/notes.md':
                    raise OSError(errno.ENOSPC, 'full')
                return original(path, *args, **kwargs)

            with patch.object(os, 'open', side_effect=fail_second):
                with self.assertRaisesRegex(OSError, 'full'):
                    PREPARE.write_tree(output, files)
            self.assertFalse(output.exists())
            self.assertEqual(marker.read_bytes(), b'keep')
            output.mkdir()
            existing = output / 'keep'
            existing.write_bytes(b'occupied')
            with self.assertRaises(FileExistsError):
                PREPARE.write_tree(output, files)
            self.assertEqual(existing.read_bytes(), b'occupied')

    def test_write_and_cleanup_failures_preserve_both_causes_and_path(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'staging'
            files = [(Path('SKILL.md'), b'one', None)]
            with patch.object(os, 'open', side_effect=OSError(errno.ENOSPC, 'full')):
                with patch.object(PREPARE.shutil, 'rmtree', side_effect=PermissionError(errno.EACCES, 'denied')):
                    with self.assertRaises(PREPARE.PreparationError) as raised:
                        PREPARE.write_tree(output, files)
            self.assertIn('full', str(raised.exception))
            self.assertIn('denied', str(raised.exception))
            self.assertIn(str(output), str(raised.exception))
            self.assertEqual(PREPARE.error_code(raised.exception), 'ENOSPC')
            self.assertTrue(output.is_dir())


    def test_python_310_grammar(self):
        self.assertGreaterEqual(sys.version_info, (3, 10))
        for filename in [ROOT / 'external' / 'prepare.py', Path(__file__)]:
            ast.parse(filename.read_text(encoding='utf-8'), feature_version=(3, 10))
