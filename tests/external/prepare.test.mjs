import { execFile, execFileSync } from 'node:child_process';
import { createServer as createProxy } from 'node:http';
import { createServer as createOrigin } from 'node:https';
import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareExternal as prepareRelease } from '../../external/prepare.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const original = Buffer.from('🔒 example\n');
const adapted = Buffer.from('🔒 adapted\n');
const revision = 'a'.repeat(40);
const spec = { source: 'original.md', bytes: original.length, sha256: hash(original) };

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'k-skills-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t, files) {
  const root = await temporary(t);
  const pkg = join(root, 'package');
  await mkdir(pkg);
  const runtime = join(pkg, 'prepare.mjs');
  for (const name of ['prepare.mjs', 'prepare.py']) {
    await writeFile(join(pkg, name), await readFile(new URL(`../../external/${name}`, import.meta.url)));
  }
  await writeFile(join(pkg, 'obsidian-edits.json'), JSON.stringify([[2, 9, 'adapted']]));
  await writeFile(join(pkg, 'sources.json'), JSON.stringify({
    demo: { repository: 'example/skills', revision, files },
    other: { repository: 'example/skills', revision, files: { 'SKILL.md': spec } },
  }));
  const { prepareExternal } = await import(pathToFileURL(runtime).href);
  const localRoot = join(root, 'inputs');
  await mkdir(join(localRoot, 'demo'), { recursive: true });
  const destination = join(root, 'prepared');
  return { prepareExternal, localRoot, destination, root, pkg, options: { ids: ['demo'], destination } };
}

async function assertAbsent(path) {
  await assert.rejects(stat(path), { code: 'ENOENT' });
}

test('the release catalog requires consent and performs no network request by default', async t => {
  const root = await temporary(t);
  const proxy = await listenProxy(t);
  const destination = join(root, 'prepared');
  for (const allowDownload of [undefined, false, 1, 'yes', {}]) {
    await assert.rejects(prepareRelease({ ids: ['obsidian-cli'], destination, allowDownload }),
      { code: 'EXTERNAL_DOWNLOAD_REQUIRED' });
  }
  assert.equal(proxy.requests.length, 0);
  await assertAbsent(destination);
});

test('local verified bytes are adapted and written exclusively for the chosen skill', async t => {
  const { prepareExternal, destination, localRoot, options } = await fixture(t, {
    'SKILL.md': { ...spec, resultSha256: hash(adapted) },
  });
  const proxy = await listenProxy(t);
  await writeFile(join(localRoot, 'demo', 'SKILL.md'), original);
  await writeFile(join(localRoot, 'demo', 'extra.md'), 'ignored');
  const result = await prepareExternal({ ...options, localRoot });
  assert.deepEqual(result, {
    directory: destination,
    files: [{ path: 'demo/SKILL.md', bytes: adapted.length, sha256: hash(adapted) }],
  });
  assert.deepEqual(await readdir(destination), ['demo']);
  assert.deepEqual(await readdir(join(destination, 'demo')), ['SKILL.md']);
  const output = join(destination, result.files[0].path);
  assert.deepEqual(await readFile(output), adapted);
  assert.equal((await stat(output)).mode & 0o777, 0o600);

  await writeFile(output, 'keep my changes');
  await assert.rejects(prepareExternal({ ...options, localRoot }), { code: 'EEXIST' });
  assert.equal(await readFile(output, 'utf8'), 'keep my changes');
  assert.equal(proxy.requests.length, 0);
});

test('missing, replaced and linked local inputs leave no output and never fall back to download', async t => {
  const { prepareExternal, destination, localRoot, options } = await fixture(t, {
    'SKILL.md': spec,
    'notes.md': spec,
  });
  const proxy = await listenProxy(t);
  const primary = join(localRoot, 'demo', 'SKILL.md');
  const secondary = join(localRoot, 'demo', 'notes.md');
  await writeFile(primary, original);
  const prepare = () => prepareExternal({ ...options, localRoot, allowDownload: true });
  await assert.rejects(prepare(), { code: 'ENOENT' });

  await writeFile(secondary, Buffer.alloc(original.length));
  await assert.rejects(prepare(), /SHA-256 mismatch/);
  await rm(secondary);
  await symlink(primary, secondary);
  await assert.rejects(prepare(), /Expected a regular file/);
  await assertAbsent(destination);
  assert.equal(proxy.requests.length, 0);
});

test('unsafe catalog paths, limits and file/directory collisions fail before fetching', async t => {
  const proxy = await listenProxy(t);
  for (const [extra, expected] of [
    [{ '../escape': spec }, /Unsafe/],
    [{ 'bad.md': { ...spec, source: '../escape' } }, /Unsafe/],
    [{ 'bad.md': { ...spec, bytes: 1024 * 1024 + 1 } }, /Invalid/],
    [{ 'SKILL.md/child': spec }, /Conflicting/],
  ]) {
    const { prepareExternal, options, destination } = await fixture(t, { 'SKILL.md': spec, ...extra });
    await assert.rejects(prepareExternal({ ...options, allowDownload: true }), expected);
    await assertAbsent(destination);
  }
  assert.equal(proxy.requests.length, 0);
});

test('a linked destination parent is rejected and left untouched', async t => {
  const { prepareExternal, options, destination } = await fixture(t, { 'SKILL.md': spec });
  const root = dirname(destination);
  const alias = join(root, 'alias');
  await symlink(root, alias);
  await assert.rejects(prepareExternal({ ...options, destination: join(alias, 'prepared') }), /without symlinks/);
  await assertAbsent(destination);
});

function env(t, key, value) {
  const prior = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
}

async function start(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

async function listenProxy(t, origin) {
  const requests = [];
  const server = createProxy();
  server.on('connect', (request, downstream, head) => {
    requests.push({ url: request.url, authorization: request.headers['proxy-authorization'] });
    if (!origin || request.url !== 'raw.githubusercontent.com:443') {
      downstream.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const upstream = connect(origin, '127.0.0.1', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(downstream);
      downstream.pipe(upstream);
    });
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
  });
  const port = await start(t, server);
  env(t, 'https_proxy', undefined);
  env(t, 'HTTPS_PROXY', `http://test:proxy%21@127.0.0.1:${port}`);
  env(t, 'no_proxy', undefined);
  env(t, 'NO_PROXY', undefined);
  return { requests, port };
}

test('bad Obsidian result hash rejects correctly pinned input before writing', async t => {
  const { prepareExternal, localRoot, destination, options } = await fixture(t, {
    'SKILL.md': { ...spec, resultSha256: hash(original) },
  });
  const proxy = await listenProxy(t);
  await writeFile(join(localRoot, 'demo', 'SKILL.md'), original);
  await assert.rejects(prepareExternal({ ...options, localRoot }), /Obsidian adaptation mismatch/);
  await assertAbsent(destination);
  assert.equal(proxy.requests.length, 0);
});

test('both raw paths reject aliases hidden before .. and accept real directories', async t => {
  const { prepareExternal, root, localRoot, destination, options } = await fixture(t, { 'SKILL.md': spec });
  const proxy = await listenProxy(t);
  const outside = join(root, 'outside');
  const real = join(outside, 'real');
  await mkdir(real, { recursive: true });
  await symlink(real, join(root, 'alias'));
  await writeFile(join(localRoot, 'demo', 'SKILL.md'), original);
  for (const overrides of [
    { destination: `${root}/alias/../prepared` },
    { localRoot: `${root}/alias/../inputs` },
  ]) {
    await assert.rejects(prepareExternal({ ...options, localRoot, ...overrides, allowDownload: true }),
      /without symlinks/);
  }
  await assert.rejects(prepareExternal({ ...options, localRoot: null, allowDownload: true }), /Invalid/);
  await assert.rejects(prepareExternal({ ...options, localRoot: `${root}/missing/../inputs` }), { code: 'ENOENT' });
  await assertAbsent(destination);
  await assertAbsent(join(outside, 'prepared'));
  const result = await prepareExternal({
    ...options,
    destination: `${outside}/../prepared`,
    localRoot: `${outside}/../inputs`,
  });
  assert.equal(result.directory, destination);
  assert.equal(proxy.requests.length, 0);
});

test('a directory without search permission cannot disappear through ..', async t => {
  if (process.getuid() === 0) return t.skip('requires an unprivileged user');
  const { root, localRoot, prepareExternal, options, destination } = await fixture(t, { 'SKILL.md': spec });
  const locked = join(root, 'locked');
  await mkdir(locked, { mode: 0 });
  await writeFile(join(localRoot, 'demo', 'SKILL.md'), original);
  await assert.rejects(prepareExternal({ ...options, localRoot, destination: `${locked}/../prepared` }),
    { code: 'EACCES' });
  await assert.rejects(prepareExternal({ ...options, localRoot: `${locked}/../inputs` }),
    { code: 'EACCES' });
  await assertAbsent(destination);
});

test('filesystem errors retain their native code across the Node API', async t => {
  const { root, prepareExternal, options } = await fixture(t, { 'SKILL.md': spec });
  await assert.rejects(prepareExternal({ ...options, destination: join(root, 'x'.repeat(256)) }),
    { code: 'ENAMETOOLONG' });
});

test('Node reports a missing Python separately from a missing local file', async t => {
  const { prepareExternal, root, options, destination } = await fixture(t, { 'SKILL.md': spec });
  env(t, 'PATH', root);
  await assert.rejects(prepareExternal(options), { code: 'EXTERNAL_PYTHON_REQUIRED' });
  await assertAbsent(destination);
});

test('the real worker uses HTTPS_PROXY, validates TLS and rejects partial, oversized and redirected responses', async t => {
  const { prepareExternal, destination, options, root, pkg } = await fixture(t, {
    'SKILL.md': spec,
    'notes.md': { ...spec, source: 'notes.md' },
  });
  const prefix = `/example/skills/${revision}/skills/demo/`;
  const requests = [];
  const keyPath = join(root, 'key.pem');
  const certPath = join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=raw.githubusercontent.com', '-addext', 'subjectAltName=DNS:raw.githubusercontent.com',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  let response = 'ok';
  const origin = createOrigin({ key: await readFile(keyPath), cert: await readFile(certPath) }, (req, res) => {
    requests.push({
      path: req.url, host: req.headers.host, sni: req.socket.servername, auth: req.headers['proxy-authorization'],
    });
    if (req.url === prefix + 'original.md') res.end(original);
    else if (response === 'ok') {
      res.setHeader('Trailer', 'X-Test');
      res.write(original);
      res.addTrailers({ 'X-Test': 'complete' });
      res.end();
    }
    else if (response === 'short') res.end(original.subarray(0, -1));
    else if (response === 'long') res.end(Buffer.alloc(original.length + 1));
    else if (response === 'broken') {
      res.writeHead(200, { 'Content-Length': original.length });
      res.write(original.subarray(0, -1), () => res.destroy());
    } else if (response === 'unfinished chunked') {
      res.socket.end(Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${original.length.toString(16)}\r\n`),
        original, Buffer.from('\r\n0\r\n'),
      ]));
    } else res.writeHead(302, { Location: 'https://raw.githubusercontent.com/redirected' }).end();
  });
  const originPort = await start(t, origin);
  const proxy = await listenProxy(t, originPort);
  env(t, 'SSL_CERT_FILE', certPath);
  env(t, 'NODE_USE_ENV_PROXY', '1');

  for (const bad of ['short', 'long', 'broken', 'unfinished chunked', 'redirect']) {
    response = bad;
    await assert.rejects(prepareExternal({ ...options, allowDownload: true }), /length|download failed/);
    await assertAbsent(destination);
  }
  response = 'ok';
  const result = await prepareExternal({ ...options, allowDownload: true });
  assert.equal(result.files.length, 2);
  assert.equal(proxy.requests.length, 12);
  assert.deepEqual(new Set(proxy.requests.map(req => req.authorization)), new Set(['Basic dGVzdDpwcm94eSE=']));
  assert.ok(proxy.requests.every(req => req.url === 'raw.githubusercontent.com:443'));
  assert.deepEqual(requests.map(req => req.path), Array.from({ length: 6 }, () =>
    [prefix + 'original.md', prefix + 'notes.md']).flat());
  assert.ok(requests.every(req => req.host === 'raw.githubusercontent.com' &&
    req.sni === 'raw.githubusercontent.com' && req.auth === undefined));

  const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  const work = join(root, 'work');
  await mkdir(work);
  const legacy = join(pkg, 'prepare.py');
  const cliOptions = { cwd: work, env: { ...process.env, PATH: work } };
  const exec = promisify(execFile);
  const { stdout } = await exec(python, [legacy, '--download', '../legacy'], cliOptions);
  assert.equal(stdout.trim(), '2 skills, 3 verified files');
  await assert.rejects(exec(python, [legacy, '../legacy', '--download'], cliOptions), { code: 2 });
  await assert.rejects(exec(python, [legacy, '../missing-consent'], cliOptions), { code: 2 });
  await assertAbsent(join(root, 'missing-consent'));
});
