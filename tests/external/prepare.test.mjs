import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  await writeFile(runtime, await readFile(new URL('../../external/prepare.mjs', import.meta.url)));
  await writeFile(join(pkg, 'obsidian-edits.json'), JSON.stringify([[2, 9, 'adapted']]));
  await writeFile(join(pkg, 'sources.json'), JSON.stringify({
    demo: { repository: 'example/skills', revision, files },
    other: { repository: 'example/skills', revision, files: { 'SKILL.md': spec } },
  }));
  const { prepareExternal } = await import(pathToFileURL(runtime).href);
  const localRoot = join(root, 'inputs');
  await mkdir(join(localRoot, 'demo'), { recursive: true });
  const destination = join(root, 'prepared');
  return { prepareExternal, localRoot, destination, options: { ids: ['demo'], destination } };
}

async function assertAbsent(path) {
  await assert.rejects(stat(path), { code: 'ENOENT' });
}

test('the release catalog requires consent and performs no network request by default', async t => {
  const root = await temporary(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const destination = join(root, 'prepared');
  await assert.rejects(prepareRelease({ ids: ['obsidian-cli'], destination, allowDownload: 'yes' }),
    { code: 'EXTERNAL_DOWNLOAD_REQUIRED' });
  assert.equal(fetch.mock.callCount(), 0);
  await assertAbsent(destination);
});

test('local verified bytes are adapted and written exclusively for the chosen skill', async t => {
  const { prepareExternal, destination, localRoot, options } = await fixture(t, {
    'SKILL.md': { ...spec, resultSha256: hash(adapted) },
  });
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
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
  assert.equal(fetch.mock.callCount(), 0);
});

test('missing, replaced and linked local inputs leave no output and never fall back to download', async t => {
  const { prepareExternal, destination, localRoot, options } = await fixture(t, {
    'SKILL.md': spec,
    'notes.md': spec,
  });
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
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
  assert.equal(fetch.mock.callCount(), 0);
});

test('incomplete and oversized downloads fail before staging any file', async t => {
  const { prepareExternal, destination, options } = await fixture(t, {
    'SKILL.md': spec,
    'notes.md': { ...spec, source: 'notes.md' },
  });
  for (const body of [original.subarray(0, -1), Buffer.alloc(original.length + 1)]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url, request) => {
      assert.equal(request.redirect, 'error');
      const prefix = `https://raw.githubusercontent.com/example/skills/${revision}/skills/demo/`;
      if (url === prefix + 'original.md') return new Response(original);
      assert.equal(url, prefix + 'notes.md');
      return new Response(body);
    });
    try {
      await assert.rejects(prepareExternal({ ...options, allowDownload: true }), /pinned length|SHA-256 mismatch/);
      assert.equal(fetch.mock.callCount(), 2);
      await assertAbsent(destination);
    } finally {
      fetch.mock.restore();
    }
  }
});

test('unsafe catalog paths, limits and file/directory collisions fail before fetching', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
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
  assert.equal(fetch.mock.callCount(), 0);
});

test('a linked destination parent is rejected and left untouched', async t => {
  const { prepareExternal, options, destination } = await fixture(t, { 'SKILL.md': spec });
  const root = dirname(destination);
  const alias = join(root, 'alias');
  await symlink(root, alias);
  await assert.rejects(prepareExternal({ ...options, destination: join(alias, 'prepared') }), /without symlinks/);
  await assertAbsent(destination);
});
