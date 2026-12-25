"""Materialize pinned external skills into a new directory without running them."""
import argparse
import errno
import hashlib
import http.client
import json
import os
import re
import selectors
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, build_opener, getproxies, proxy_bypass

ROOT = Path(__file__).resolve().parent
MAX_FILES = 128
MAX_FILE_BYTES = 1024 * 1024
MAX_TOTAL_BYTES = 4 * MAX_FILE_BYTES
DOWNLOAD_SECONDS = 30
SEGMENT = re.compile(r'[A-Za-z0-9_-][A-Za-z0-9._-]*')
SHA256 = re.compile(r'[a-f0-9]{64}')
REVISION = re.compile(r'[a-f0-9]{40}')
LENGTH_ERROR = 'External download length differs from pinned length'
PROXY_ERROR = 'Invalid or unsupported HTTPS proxy'


class PreparationError(ValueError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def load_json(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8'))


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def relative_parts(path):
    if not isinstance(path, str) or not all(matches(SEGMENT, part) for part in path.split('/')):
        raise PreparationError('Unsafe external file path')
    return path.split('/')


def plan_files(catalog, ids):
    if not isinstance(ids, list) or not ids or not all(isinstance(item, str) for item in ids):
        raise PreparationError('Choose a nonempty selection of distinct external skill IDs')
    if len(set(ids)) != len(ids):
        raise PreparationError('Choose a nonempty selection of distinct external skill IDs')

    jobs = []
    total = 0
    for name in ids:
        if not matches(SEGMENT, name) or name not in catalog:
            raise PreparationError('Unknown external skill ID')
        source = catalog[name]
        if not isinstance(source, dict):
            raise PreparationError(f'Invalid external source for {name}')
        repository = source.get('repository')
        revision = source.get('revision')
        files = source.get('files')
        if (len(relative_parts(repository)) != 2 or not matches(REVISION, revision)
                or not isinstance(files, dict) or 'SKILL.md' not in files):
            raise PreparationError(f'Invalid external source for {name}')

        for path, spec in files.items():
            output = Path(name, *relative_parts(path))
            if (not isinstance(spec, dict) or ('local' in spec) == ('source' in spec)
                    or type(spec.get('bytes')) is not int or not 0 < spec['bytes'] <= MAX_FILE_BYTES
                    or not matches(SHA256, spec.get('sha256'))
                    or ('resultSha256' in spec and not matches(SHA256, spec['resultSha256']))):
                raise PreparationError(f'Invalid external file entry for {output}')
            total += spec['bytes']
            if len(jobs) >= MAX_FILES or total > MAX_TOTAL_BYTES:
                raise PreparationError('External source exceeds preparation limits')
            if 'local' in spec:
                local = ROOT.joinpath(*relative_parts(spec['local']))
                url = None
            else:
                local = None
                relative_parts(spec['source'])
                url = f"https://raw.githubusercontent.com/{repository}/{revision}/skills/{name}/{spec['source']}"
            jobs.append((output, spec, local, url))

    outputs = {job[0] for job in jobs}
    for path in outputs:
        if outputs.intersection(path.parents):
            raise PreparationError(f'Conflicting external output path: {path}')
    return jobs


def require_directory(path):
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise PreparationError(f'Expected a directory without symlinks: {path}')


def checked_path(raw, *, new_leaf=False):
    if not isinstance(raw, str) or not raw or '\0' in raw or raw.startswith('//'):
        raise PreparationError('Invalid external directory path')
    current = Path('/')
    parts = [part for part in raw.split('/') if part]
    if not raw.startswith('/'):
        current = checked_path(os.getcwd())
    leaf = parts.pop() if new_leaf and parts and parts[-1] not in ('.', '..') else None
    for part in parts:
        if part == '..':
            require_directory(current / '..')
            current = current.parent
        elif part != '.':
            current = current / part
        require_directory(current)

    if new_leaf:
        if leaf is not None:
            current = current / leaf
            try:
                current.lstat()
            except FileNotFoundError:
                return current
        raise PreparationError('Choose a new directory', 'EEXIST')
    return current


def read_local(path, expected):
    checked_path(str(path.parent))

    def check(info):
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != expected:
            raise PreparationError(f'Expected a regular file of {expected} bytes: {path}')

    check(path.lstat())
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        check(os.fstat(stream.fileno()))
        return stream.read(expected + 1)


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class StrictChunkResponse(http.client.HTTPResponse):
    def _read_and_discard_trailer(self):
        # The stdlib decoder accepts EOF in place of the final empty trailer line.
        while True:
            line = self.fp.readline(65537)
            if len(line) > 65536:
                raise http.client.LineTooLong('trailer line')
            if not line.endswith(b'\r\n'):
                raise http.client.IncompleteRead(b'')
            if line == b'\r\n':
                return


class StrictHTTPSConnection(http.client.HTTPSConnection):
    response_class = StrictChunkResponse


class StrictHTTPSHandler(HTTPSHandler):
    def https_open(self, request):
        return self.do_open(StrictHTTPSConnection, request, context=self._context)


def _fetch_one(url, expected):
    proxies = getproxies()
    proxy = proxies.get('https')
    if proxy:
        # Keep urllib's bypass rules, including lowercase environment precedence.
        if proxy_bypass(urlsplit(url).netloc):
            proxies = {}
        else:
            try:
                address = proxy if '://' in proxy else 'http://' + proxy
                parsed = urlsplit(address)
                if (parsed.scheme != 'http' or not parsed.hostname or parsed.port == 0
                        or parsed.path not in ('', '/') or parsed.query or parsed.fragment
                        or any(char.isspace() for char in proxy)):
                    raise ValueError
            except ValueError:
                raise PreparationError(PROXY_ERROR) from None
            proxies = {'https': address}
    opener = build_opener(ProxyHandler(proxies), RejectRedirect(), StrictHTTPSHandler())
    try:
        with opener.open(url, timeout=DOWNLOAD_SECONDS) as response:
            if not 200 <= response.status < 300:
                raise PreparationError('External download returned an unexpected HTTP status')
            lengths = response.headers.get_all('Content-Length', [])
            if (lengths and (len(lengths) != 1 or lengths[0].strip() != str(expected)
                             or response.chunked)):
                raise PreparationError(LENGTH_ERROR)
            data = response.read(expected + 1)
            if len(data) != expected or response.length or not response.isclosed():
                raise PreparationError(LENGTH_ERROR)
            return data
    except (OSError, http.client.HTTPException, ValueError) as error:
        if isinstance(error, PreparationError):
            raise
        # The transport exception can include an address supplied through the proxy environment.
        raise PreparationError('External download failed') from None


def _download(output, expected):
    end = time.monotonic() + DOWNLOAD_SECONDS
    command = [sys.executable, '-I', '-B', str(ROOT / 'prepare.py'), '--fetch-one', str(output), '--download']
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as worker, selectors.DefaultSelector() as selector:
        try:
            selector.register(worker.stdout, selectors.EVENT_READ)
            data = bytearray()
            while True:
                remaining = end - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise subprocess.TimeoutExpired(command, DOWNLOAD_SECONDS)
                chunk = os.read(worker.stdout.fileno(), min(65536, expected + 1 - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
                if len(data) > expected:
                    raise PreparationError('External download exceeds pinned length')
            status = worker.wait(timeout=max(0, end - time.monotonic()))
            if status == 3:
                raise PreparationError(LENGTH_ERROR)
            if status == 4:
                raise PreparationError(PROXY_ERROR)
            if status:
                raise PreparationError('External download failed')
            return bytes(data)
        except subprocess.TimeoutExpired:
            raise PreparationError('External download timed out') from None
        finally:
            if worker.poll() is None:
                worker.kill()
            worker.wait()


def fetch_worker(path):
    name = path.split('/', 1)[0]
    jobs = plan_files(load_json('sources.json'), [name])
    for output, spec, _, url in jobs:
        if str(output) == path and url:
            try:
                sys.stdout.buffer.write(_fetch_one(url, spec['bytes']))
            except PreparationError as error:
                if str(error) == LENGTH_ERROR:
                    return 3
                if str(error) == PROXY_ERROR:
                    return 4
                return 1
            return 0
    return 1


def digest(data):
    return hashlib.sha256(data).hexdigest()


def checked(data, spec, output):
    if len(data) != spec['bytes'] or digest(data) != spec['sha256']:
        raise PreparationError(f'External source length or SHA-256 mismatch: {output}')
    return data


def load_edits():
    edits = load_json('obsidian-edits.json')
    if not isinstance(edits, list):
        raise PreparationError('Invalid Obsidian adaptation offsets')
    offset = 0
    for edit in edits:
        if not isinstance(edit, list) or len(edit) != 3:
            raise PreparationError('Invalid Obsidian adaptation offsets')
        start, end, replacement = edit
        if type(start) is not int or type(end) is not int or not offset <= start <= end or not isinstance(replacement, str):
            raise PreparationError('Invalid Obsidian adaptation offsets')
        offset = end
    return edits


def adapt(data, edits, expected, output):
    text = data.decode('utf-8')
    parts = []
    offset = 0
    for start, end, replacement in edits:
        if end > len(text):
            raise PreparationError('Invalid Obsidian adaptation offsets')
        parts.extend((text[offset:start], replacement))
        offset = end
    parts.append(text[offset:])
    data = ''.join(parts).encode('utf-8')
    if digest(data) != expected:
        raise PreparationError(f'Obsidian adaptation mismatch: {output}')
    return data


OPENROUTER_READMES = {
    'openrouter-models/README.md',
    'openrouter-typescript-sdk/README.md',
}


def adapt_openrouter_readme(data, url, expected, output):
    root = url.rsplit('/', 3)[0].replace('raw.githubusercontent.com/', 'github.com/', 1)
    repository, revision = root.rsplit('/', 1)
    blob = f'{repository}/blob/{revision}'.encode()
    data = data.replace(b'(../../README.md#installing)', b'(' + blob + b'/README.md#installing)')
    data = data.replace(b'(../openrouter-agent-migration/README.md)',
                        b'(' + blob + b'/skills/openrouter-agent-migration/README.md)')
    if digest(data) != expected:
        raise PreparationError(f'OpenRouter README adaptation mismatch: {output}')
    return data


def write_tree(target, files):
    target.mkdir(mode=0o700)
    try:
        target.chmod(0o700)
        for path, data, _ in files:
            parent = target
            for part in path.parts[:-1]:
                parent /= part
                try:
                    parent.mkdir(mode=0o700)
                except FileExistsError:
                    require_directory(parent)
                else:
                    parent.chmod(0o700)
            fd = os.open(target / path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                os.fchmod(stream.fileno(), 0o600)
                stream.write(data)
    except BaseException as error:
        try:
            shutil.rmtree(target)
        except OSError as cleanup:
            raise PreparationError(
                f'{error}. Could not remove incomplete external staging directory {target}: {cleanup}',
                error_code(error),
            ) from error
        raise


def prepare_external(ids, destination, allow_download=False, **inputs):
    jobs = plan_files(load_json('sources.json'), ids)
    target = checked_path(destination, new_leaf=True)
    local_root = checked_path(inputs['localRoot']) if 'localRoot' in inputs else None
    if local_root is None and allow_download is not True and any(job[3] for job in jobs):
        raise PreparationError('External skill preparation requires local files or download consent',
                               'EXTERNAL_DOWNLOAD_REQUIRED')
    edits = load_edits() if any(
        str(output) not in OPENROUTER_READMES and 'resultSha256' in spec
        for output, spec, _, _ in jobs
    ) else []
    files = []
    total = 0
    for output, spec, local, url in jobs:
        if local is not None:
            data = read_local(local, spec['bytes'])
        elif local_root is not None:
            data = read_local(local_root / output, spec['bytes'])
        else:
            data = _download(output, spec['bytes'])
        data = checked(data, spec, output)
        result_hash = spec.get('resultSha256')
        if result_hash is not None:
            if str(output) in OPENROUTER_READMES:
                data = adapt_openrouter_readme(data, url, result_hash, output)
            else:
                data = adapt(data, edits, result_hash, output)
        total += len(data)
        if len(data) > MAX_FILE_BYTES or total > MAX_TOTAL_BYTES:
            raise PreparationError('External output exceeds preparation limits')
        files.append((output, data, result_hash or spec['sha256']))

    if checked_path(destination, new_leaf=True) != target:
        raise PreparationError('External staging path changed during preparation')
    write_tree(target, files)
    return {
        'directory': str(target),
        'files': [{'path': str(path), 'bytes': len(data), 'sha256': sha256}
                  for path, data, sha256 in files],
    }


def error_code(error):
    if isinstance(error, PreparationError):
        return error.code
    if isinstance(error, OSError):
        return errno.errorcode.get(error.errno)
    return None


def main():
    if sys.version_info < (3, 10):
        message = 'Python 3.10+ is required for external skill preparation'
        if '--request-json' in sys.argv:
            print(json.dumps({'error': {'message': message, 'code': 'EXTERNAL_PYTHON_REQUIRED'}}))
        else:
            print(message, file=sys.stderr)
        return 2
    args = sys.argv[1:]
    if len(args) == 3 and args[0] == '--fetch-one' and args[2] == '--download':
        return fetch_worker(args[1])
    if args in (['--request-json'], ['--request-json', '--download']):
        try:
            request = json.load(sys.stdin)
            result = prepare_external(allow_download=len(args) == 2, **request)
            response = {'result': result}
        except (OSError, ValueError, TypeError) as error:
            response = {'error': {'message': str(error), 'code': error_code(error)}}
        print(json.dumps(response))
        return 0

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination')
    parser.add_argument('--download', action='store_true', required=True)
    options = parser.parse_args()
    ids = list(load_json('sources.json'))
    try:
        result = prepare_external(ids, options.destination, allow_download=options.download)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 2 if error_code(error) == 'EEXIST' else 1
    print(f"{len(ids)} skills, {len(result['files'])} verified files")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
