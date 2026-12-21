import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveAdapters } from '../../installer/adapters/index.mjs';

const file = (path, slot = 'skills') => ({ path, slot });
const skill = (...files) => [{ id: 'demo', files }];

async function fixture(t) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'k-skills-adapters-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'sandbox');
  await mkdir(root, { mode: 0o700 });
  const executable = join(temp, 'client');
  await writeFile(executable, '#!/bin/sh\ntouch "$0-was-launched"\n', { mode: 0o700 });
  const client = (name = 'codex', scope = 'user', path = root) => ({
    client: name, executable, roots: [{ scope, root: path }],
  });
  async function resolve(input = client(), components = skill(file('SKILL.md'))) {
    return resolveAdapters({ clients: [input], components }).then(result => result.clients[0]);
  }
  return { temp, root, client, resolve, executable };
}

async function snapshot(path, inaccessible = []) {
  const info = await lstat(path);
  const entry = { mode: info.mode, links: info.nlink };
  if (inaccessible.includes(path)) return entry;
  if (info.isSymbolicLink()) entry.link = await readlink(path);
  else if (info.isFile()) entry.bytes = await readFile(path);
  else if (info.isDirectory()) {
    entry.children = [];
    for (const name of (await readdir(path)).sort()) {
      entry.children.push([name, await snapshot(join(path, name), inaccessible)]);
    }
  }
  return entry;
}

test('maps documented layouts, preserves nested files, and leaves each destination absent', async t => {
  const { root, temp, client, resolve } = await fixture(t);
  const layouts = [
    ['codex', 'user', '.agents'],
    ['codex', 'workspace', '.agents'],
    ['cursor', 'user', '.cursor'],
    ['cursor', 'workspace', '.cursor'],
    ['antigravity', 'user', '.gemini/config'],
    ['antigravity', 'workspace', '.agents'],
    ['antigravity', 'legacy-workspace', '.agent'],
  ];

  for (const [name, scope, prefix] of layouts) {
    const components = skill(file('SKILL.md'), file('assets/icon.svg'), file('references/notes/delivery.md'));
    const result = await resolve(client(name, scope), components);
    assert.equal(result.adapterVersion, 1);
    assert.deepEqual([result.client, result.root, result.scope], [name, root, scope]);
    assert.deepEqual([result.available, result.sessionLoad, result.issues], [true, 'unverified', []]);
    assert.deepEqual(result.targets.map(target => [target.relativePath, target.fileState, target.issues]), [
      [prefix + '/skills/demo/SKILL.md', 'missing', []],
      [prefix + '/skills/demo/assets/icon.svg', 'missing', []],
      [prefix + '/skills/demo/references/notes/delivery.md', 'missing', []],
    ]);
    assert.deepEqual(result.targets.map(target => target.sourcePath), [
      'SKILL.md', 'assets/icon.svg', 'references/notes/delivery.md',
    ]);
    for (const sourceDir of ['.', 'skills/demo']) {
      assert.deepEqual(await resolve(client(name, scope), [{ ...components[0], sourceDir }]), result);
    }
  }
  const { clients, conflicts } = await resolveAdapters({
    clients: ['codex', 'cursor', 'antigravity'].map(name => client(name)),
    components: skill(file('demo.md', 'templates')),
  });
  assert.deepEqual(clients.map(({ targets }) => targets.map(target => target.relativePath)), [
    ['.k-skills/templates/codex/demo/demo.md'],
    ['.k-skills/templates/cursor/demo/demo.md'],
    ['.k-skills/templates/antigravity/demo/demo.md'],
  ]);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual((await readdir(temp)).sort(), ['client', 'sandbox']);
});

test('reports executable evidence independently of destination files and accepts executable wrappers', async t => {
  const { client, resolve, root, temp, executable } = await fixture(t);
  const folder = join(root, '.agents/skills/demo');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), 'existing');
  const alias = join(temp, 'wrapper');
  await symlink(executable, alias);
  const before = await snapshot(temp);
  assert.equal((await resolve()).sessionLoad, 'unverified');
  assert.equal((await resolve({ ...client(), executable: alias })).available, true);
  assert.deepEqual(await snapshot(temp), before);
  for (const path of [executable, alias]) {
    await assert.rejects(lstat(path + '-was-launched'), { code: 'ENOENT' });
  }
  const broken = join(temp, 'broken-client');
  await symlink(join(temp, 'missing'), broken);
  const fifo = join(temp, 'client-fifo');
  execFileSync('mkfifo', [fifo]);

  for (const [path, code] of [
    [null, 'executable-unspecified'],
    [join(temp, 'missing'), 'executable-missing'],
    [broken, 'executable-missing'],
    [temp, 'executable-wrong-type'],
    [fifo, 'executable-wrong-type'],
    ['./client', 'invalid-executable'],
  ]) {
    const result = await resolve({ ...client(), executable: path });
    assert.equal(result.available, false);
    assert.equal(result.sessionLoad, 'unavailable');
    assert.equal(result.issues[0].code, code);
    assert.equal(result.targets[0].fileState, 'present');
  }

  await chmod(executable, 0o600);
  assert.equal((await resolve()).issues[0].code, 'executable-inaccessible');
  assert.deepEqual((await resolve({ ...client(), roots: [] })).issues.map(issue => issue.code), [
    'executable-inaccessible', 'root-unspecified',
  ]);
  assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), 'existing');
});

test('requires a single explicit root and scope without falling back to another layout', async t => {
  const { client, resolve, root, temp } = await fixture(t);
  const cases = [
    [[...client().roots, ...client('codex', 'workspace').roots], 'ambiguous-root'],
    [[...client().roots, ...client('codex', 'user', temp).roots], 'ambiguous-root'],
    [[], 'root-unspecified'],
    [undefined, 'root-unspecified'],
    [null, 'invalid-root'],
    ['invalid', 'invalid-root'],
    [{}, 'invalid-root'],
    [[null], 'invalid-root'],
    [[{ scope: 'user' }], 'invalid-root'],
    [[{ root, scope: 1 }], 'invalid-root'],
    [client('codex', 'legacy-workspace').roots, 'unsupported-scope'],
    [client('codex', 'toString').roots, 'unsupported-scope'],
    [client('codex', 'user', '/').roots, 'invalid-root'],
    [client('codex', 'user', './relative').roots, 'invalid-root'],
    [client('codex', 'user', root + '/../sandbox').roots, 'invalid-root'],
    [client('codex', 'user', root + '//repeat').roots, 'invalid-root'],
    [client('codex', 'user', root + '/').roots, 'invalid-root'],
    [client('codex', 'user', join(root, 'absent')).roots, 'root-missing'],
    [client('codex', 'user', join(temp, 'client')).roots, 'wrong-type'],
  ];
  for (const [roots, code] of cases) {
    const result = await resolve({ ...client(), roots });
    assert.equal(result.available, false);
    assert.equal(result.sessionLoad, 'unavailable');
    assert.equal(result.root, null);
    assert.equal(result.scope, null);
    assert.deepEqual(result.targets, []);
    assert.deepEqual(result.issues.map(issue => issue.code), [code]);
  }
  assert.equal((await resolve({ ...client(), roots: [...client().roots, ...client().roots] })).root, root);
  assert.equal((await resolve(client('unknown'))).issues[0].code, 'unsupported-client');
  const discovery = await resolveAdapters({ clients: [client()], components: [] });
  assert.equal(discovery.clients[0].available, true);
  assert.deepEqual(discovery.clients[0].targets, []);
  assert.deepEqual(discovery.conflicts, []);
});

test('rejects malformed calls before inspecting any client', async () => {
  const untouched = { get executable() { assert.fail('caller validation must precede inspection'); } };
  const valid = skill(file('SKILL.md'));
  const rejected = [
    undefined, null, 7, [], {},
    { clients: null, components: valid },
    { clients: [], components: null },
    { clients: [], components: [{ id: 'demo' }] },
    { clients: [], components: [{ id: 'demo', files: null }] },
  ];
  for (const bad of [null, 7, []]) {
    rejected.push({ clients: [untouched, bad], components: valid });
    for (const clients of [[], [untouched]]) {
      rejected.push(
        { clients, components: [...valid, bad] },
        { clients, components: skill(file('SKILL.md'), bad) },
      );
    }
  }
  for (const input of rejected) await assert.rejects(resolveAdapters(input), TypeError);
});

test('blocks symlinks at ancestors, selected root, destination directory and target', async t => {
  const { client, resolve, root, temp } = await fixture(t);
  const outside = join(temp, 'outside');
  await mkdir(outside);
  await mkdir(join(outside, 'nested'));
  await writeFile(join(outside, 'sentinel'), 'untouched');
  const alias = join(temp, 'alias');
  await symlink(outside, alias);
  const before = await snapshot(temp);
  for (const path of [alias, join(alias, 'nested')]) {
    const result = await resolve(client('codex', 'user', path));
    assert.deepEqual(result.issues, [{ code: 'symlink', path: alias }]);
    assert.deepEqual(result.targets, []);
  }
  assert.deepEqual(await snapshot(temp), before);

  const dir = join(root, '.agents');
  await symlink(outside, dir);
  assert.deepEqual((await resolve()).targets[0].issues, [{ code: 'symlink', path: dir }]);
  assert.equal(await readlink(dir), outside);
  await rm(dir);

  const folder = join(dir, 'skills/demo');
  await mkdir(folder, { recursive: true });
  const destination = join(folder, 'SKILL.md');
  for (const target of [join(outside, 'sentinel'), join(outside, 'missing'), destination]) {
    await symlink(target, destination);
    const [resolved] = (await resolve()).targets;
    assert.equal(resolved.fileState, 'blocked');
    assert.deepEqual(resolved.issues, [{ code: 'symlink', path: destination }]);
    assert.equal(await readlink(destination), target);
    await rm(destination);
  }
  assert.equal(await readFile(join(outside, 'sentinel'), 'utf8'), 'untouched');
});

test('rechecks the destination after substitution with a rehearsed client link', async t => {
  const { resolve, root, temp } = await fixture(t);
  const selected = [{ id: 'architecture-patterns', files: [file('SKILL.md')] }];
  const directory = join(root, '.agents/skills/architecture-patterns');
  const outside = join(temp, 'staged-copy');
  await mkdir(directory, { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'SKILL.md'), 'sentinel');
  let before = await snapshot(temp);
  assert.equal((await resolve(undefined, selected)).targets[0].fileState, 'missing');
  assert.deepEqual(await snapshot(temp), before);

  await rm(directory, { recursive: true });
  await symlink(outside, directory);
  before = await snapshot(temp);
  const [target] = (await resolve(undefined, selected)).targets;
  assert.equal(target.relativePath, '.agents/skills/architecture-patterns/SKILL.md');
  assert.deepEqual(target.issues, [{ code: 'symlink', path: directory }]);
  assert.deepEqual(await snapshot(temp), before);
});

test('distinguishes existing readable files from directory, FIFO and hardlink conflicts', async t => {
  const { resolve, root, temp } = await fixture(t);
  const folder = join(root, '.agents/skills/demo');
  const destination = join(folder, 'SKILL.md');
  async function checkBlocked(code) {
    const [target] = (await resolve()).targets;
    assert.equal(target.fileState, 'blocked');
    assert.equal(target.relativePath, '.agents/skills/demo/SKILL.md');
    assert.deepEqual(target.issues, [{ code, path: destination }]);
  }
  await mkdir(destination, { recursive: true });
  await checkBlocked('wrong-type');
  await rm(destination, { recursive: true });
  execFileSync('mkfifo', [destination]);
  await checkBlocked('wrong-type');
  await rm(destination);
  const original = join(temp, 'original');
  await writeFile(original, 'untouched');
  await link(original, destination);
  await checkBlocked('hardlink');
  await rm(destination);
  await writeFile(destination, 'occupied');
  const [present] = (await resolve()).targets;
  assert.equal(present.fileState, 'present');
  assert.deepEqual(present.issues, []);
  const [blocked] = (await resolve(undefined, skill(file('SKILL.md/child')))).targets;
  assert.equal(blocked.fileState, 'blocked');
  assert.deepEqual(blocked.issues, [{ code: 'wrong-type', path: destination }]);
  assert.equal(await readFile(destination, 'utf8'), 'occupied');
  const [tooLong] = (await resolve(undefined, skill(file('x'.repeat(256))))).targets;
  assert.equal(tooLong.fileState, 'blocked');
  assert.deepEqual(tooLong.issues, [{
    code: 'stat-failed', path: join(folder, 'x'.repeat(256)), errno: 'ENAMETOOLONG',
  }]);
});

test('checks write access without changing file availability', { skip: process.getuid() === 0 }, async t => {
  const { resolve, root, temp } = await fixture(t);
  await chmod(root, 0o500);
  try {
    const restricted = await snapshot(temp);
    const [target] = (await resolve()).targets;
    assert.equal(target.fileState, 'missing');
    assert.deepEqual(target.issues, [{ code: 'destination-not-writable', path: root, errno: 'EACCES' }]);
    assert.deepEqual(await snapshot(temp), restricted);
  } finally {
    await chmod(root, 0o700);
  }
  const folder = join(root, '.agents/skills/demo');
  const path = join(folder, 'SKILL.md');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(path, 'occupied', { mode: 0o600 });
  const before = await snapshot(temp);
  await chmod(root, 0o500);
  try {
    const restricted = await snapshot(temp);
    assert.deepEqual((await resolve()).targets[0].issues, []);
    assert.deepEqual(await snapshot(temp), restricted);
  } finally {
    await chmod(root, 0o700);
  }
  await chmod(folder, 0o500);
  try {
    const restricted = await snapshot(temp);
    const [existing, missing] = (await resolve(undefined, skill(file('SKILL.md'), file('other')))).targets;
    assert.equal(existing.fileState, 'present');
    assert.equal(missing.fileState, 'missing');
    for (const target of [existing, missing]) {
      assert.deepEqual(target.issues, [{ code: 'destination-not-writable', path: folder, errno: 'EACCES' }]);
    }
    assert.deepEqual(await snapshot(temp), restricted);
  } finally {
    await chmod(folder, 0o700);
  }

  for (const [node, defaultMode] of [[path, 0o600], [folder, 0o700]]) {
    await chmod(node, 0o000);
    try {
      const restricted = await snapshot(temp, [node]);
      const [target] = (await resolve()).targets;
      assert.equal(target.fileState, 'blocked');
      assert.deepEqual(target.issues, [{ code: 'access-denied', path: node, errno: 'EACCES' }]);
      assert.deepEqual(await snapshot(temp, [node]), restricted);
    } finally {
      await chmod(node, defaultMode);
    }
  }
  assert.deepEqual(await snapshot(temp), before);
});

test('rejects unsafe paths and unsupported slots before deriving a destination', async t => {
  const { resolve, root } = await fixture(t);
  const invalidCharacters = ['\0', '\n', '\x7f', ...'\\:*?[]{}$`|&;<>()'];
  const files = ['', '/absolute', '//unc/x', '../escape', 'a//b', './x', 'a/../b', 'a/', 'C:/x',
    ...invalidCharacters.map(character => 'a' + character + 'b')].map(path => file(path));
  const invalidIds = ['', 'a/b', '../escaped', ...invalidCharacters.map(character => 'a' + character + 'b')];
  const unknownSlots = ['rules', 'planning', 'review', 'ci', null];
  const result = await resolve(undefined, [
    ...skill(...files, ...unknownSlots.map(slot => file('rule.md', slot))),
    ...invalidIds.map(id => ({ id, files: [file('SKILL.md')] })),
  ]);
  for (const target of result.targets) {
    assert.equal(target.relativePath, null);
    assert.equal(target.fileState, 'blocked');
  }
  assert.deepEqual(result.targets.map(target => target.issues[0].code), [
    ...Array(files.length).fill('invalid-path'),
    ...Array(unknownSlots.length).fill('unsupported-slot'),
    ...Array(invalidIds.length).fill('invalid-path'),
  ]);
  assert.deepEqual(await readdir(root), []);
});

test('preserves valid Unicode and rejects aliases caused by malformed strings', async t => {
  const { client, resolve, root, temp } = await fixture(t);
  const valid = ['\uFFFD', '🧪'];
  const invalid = ['\ud800', '\udc00'];
  for (const surrogate of invalid) assert.deepEqual(Buffer.from(surrogate), Buffer.from(valid[0]));
  for (const character of [...invalid, '\0', '\n', '\x7f']) {
    const result = await resolve({
      ...client('codex', 'user', root + character), executable: join(temp, 'client' + character),
    });
    assert.deepEqual(result.issues.map(issue => issue.code), ['invalid-executable', 'invalid-root']);
  }
  for (const character of valid) {
    const name = 'a' + character;
    const selectedRoot = join(root, name);
    await mkdir(selectedRoot);
    const executable = join(temp, 'client' + character);
    await symlink(client().executable, executable);
    const result = await resolve({ ...client('codex', 'user', selectedRoot), executable }, [
      { id: name, files: [file('.hidden'), file('-x'), file('résumé ' + character)] },
    ]);
    assert.equal(result.available, true);
    assert.deepEqual(result.targets.map(target => target.relativePath),
      ['.hidden', '-x', 'résumé ' + character].map(path => '.agents/skills/' + name + '/' + path));
  }
  for (const character of invalid) {
    const { targets } = await resolve(undefined, [
      { id: 'a' + character, files: [file('SKILL.md')] },
      ...skill(file('x' + character)),
    ]);
    assert.deepEqual(targets.map(target => [target.relativePath, target.issues[0].code]), [
      [null, 'invalid-path'], [null, 'invalid-path'],
    ]);
  }
});

test('detects equal and nested file destinations across clients and selected files', async t => {
  const { client, root, temp } = await fixture(t);
  const { conflicts } = await resolveAdapters({
    clients: [client('codex', 'workspace'), client('antigravity', 'workspace')],
    components: skill(file('notes'), file('notes/details.md'), file('notes-backup')),
  });
  const directory = join(root, '.agents/skills/demo');
  assert.deepEqual(conflicts.map(({ code, path, targets }) => [code, path, targets.length]), [
    ['duplicate-destination', join(directory, 'notes'), 2],
    ['duplicate-destination', join(directory, 'notes/details.md'), 2],
    ['overlapping-destinations', join(directory, 'notes/details.md'), 4],
    ['duplicate-destination', join(directory, 'notes-backup'), 2],
  ]);
  assert.deepEqual(conflicts[0].targets, [
    { clientIndex: 0, targetIndex: 0 }, { clientIndex: 1, targetIndex: 0 },
  ]);
  assert.deepEqual(conflicts[2], {
    code: 'overlapping-destinations',
    path: join(directory, 'notes/details.md'),
    ancestorPath: join(directory, 'notes'),
    targets: [
      { clientIndex: 0, targetIndex: 0 }, { clientIndex: 1, targetIndex: 0 },
      { clientIndex: 0, targetIndex: 1 }, { clientIndex: 1, targetIndex: 1 },
    ],
  });

  const local = await resolveAdapters({
    clients: [client()], components: skill(file('a'), file('a'), file('a/b'), file('ab'), file('ab/b', 'templates')),
  });
  assert.deepEqual(local.conflicts.map(({ code }) => code), ['duplicate-destination', 'overlapping-destinations']);
  const distinct = await resolveAdapters({
    clients: [client('codex'), client('cursor')], components: skill(file('SKILL.md')),
  });
  assert.deepEqual(distinct.conflicts, []);
  const otherRoot = join(temp, 'other');
  await mkdir(otherRoot);
  const sameRelative = await resolveAdapters({
    clients: [client(), client('codex', 'user', otherRoot)],
    components: skill(file('SKILL.md')),
  });
  assert.deepEqual(sameRelative.clients.map(({ targets }) => targets[0].relativePath), [
    '.agents/skills/demo/SKILL.md', '.agents/skills/demo/SKILL.md',
  ]);
  assert.deepEqual(sameRelative.conflicts, []);
  const templates = await resolveAdapters({
    clients: [client()], components: skill(file('demo.md', 'templates'), file('demo.md', 'templates')),
  });
  assert.equal(templates.conflicts[0].path, join(root, '.k-skills/templates/codex/demo/demo.md'));
});

test('checks overlapping roots and includes unavailable and blocked destinations', async t => {
  const { client, root, temp } = await fixture(t);
  const nested = join(root, '.agents/skills/demo/inner');
  const overlap = join(nested, '.cursor/skills/demo/x');
  await mkdir(nested, { recursive: true });
  const input = {
    clients: [client(), client('cursor', 'workspace', nested)],
    components: skill(file('inner/.cursor/skills/demo/x'), file('x')),
  };
  const first = await resolveAdapters(input);
  assert.deepEqual(first.conflicts, [{
    code: 'duplicate-destination', path: overlap,
    targets: [{ clientIndex: 0, targetIndex: 0 }, { clientIndex: 1, targetIndex: 1 }],
  }]);
  assert.deepEqual((await resolveAdapters(input)).conflicts, first.conflicts);
  await symlink(temp, join(nested, '.cursor'));
  input.clients[1].executable = null;
  const blocked = await resolveAdapters(input);
  assert.equal(blocked.clients[1].available, false);
  assert.equal(blocked.clients[1].targets[1].fileState, 'blocked');
  assert.deepEqual(blocked.conflicts, first.conflicts);
});
