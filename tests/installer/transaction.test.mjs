import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildPlan, discoverClients } from '../../installer/plan.mjs';
import { loadRelease, prepareSelection } from '../../installer/release.mjs';
import { digest, encode, parseStrictJson, statePaths, withLocks } from '../../installer/state.mjs';
import { verifyEntries } from '../../installer/verify.mjs';
import { applyPlan, hasJournal, planRollback, readReceipt, readRecovery, recover, rollbackAvailable } from '../../installer/transaction.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ks-kit-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin', 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const env = { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH };
  const clients = await discoverClients(env, []);
  const release = await loadRelease();
  const context = { home, clients, release, env };
  const selection = [{ client: 'codex', scope: 'user', id: 'babysit-pr' }];
  const prepared = await prepareSelection(release, ['babysit-pr']);
  async function plan(action, receipt) {
    return buildPlan({ ...context, action, receipt, prepared, selection });
  }
  return { context, home, prepared, plan, script: join(home, '.agents/skills/babysit-pr/scripts/pr-wait') };
}

test('discovers Cursor and Antigravity CLI aliases while preferring the existing names', async (t) => {
  const { home } = await fixture(t);
  const bin = join(home, 'bin');
  const env = { HOME: home, PATH: bin };
  for (const name of ['cursor-agent', 'agy']) {
    await writeFile(join(bin, name), '', { mode: 0o700 });
  }
  const aliases = await discoverClients(env, []);
  assert.deepEqual(aliases.map(({ executable }) => executable),
    ['codex', 'cursor-agent', 'agy'].map((name) => join(bin, name)));
  for (const name of ['cursor', 'antigravity']) {
    await writeFile(join(bin, name), '', { mode: 0o700 });
  }
  const canonical = await discoverClients(env, []);
  assert.deepEqual(canonical.map(({ executable }) => executable),
    ['codex', 'cursor', 'antigravity'].map((name) => join(bin, name)));
});

test('reads strictly and rejects duplicate escaped keys, nonintegers and noncanonical state', () => {
  for (const raw of ['{"a":1,"\\u0061":2}', '2.0', '1e2', '{"constructor":0}', '"\\ud800"', '\ufeff{}']) {
    assert.throws(() => parseStrictJson(raw), raw);
  }
  assert.throws(() => parseStrictJson(' {"a":1}', { canonical: true }));
  assert.deepEqual(parseStrictJson('{"a":[true,null,0]}'), { a: [true, null, 0] });
});

test('install, noop, force-write reinstall, restore and rollback preserve executable mode and prior absence', async (t) => {
  const { context, home, prepared, plan, script } = await fixture(t);
  await withLocks(home, [], 'exclusive', async () => {
    await applyPlan(context, await plan('install', null), prepared, () => {});
    assert.equal((await stat(script)).mode & 0o7777, 0o700);
    let receipt = await readReceipt(context);
    assert.equal((await plan('install', receipt)).operations.length, 0);
    assert.equal((await plan('reinstall', receipt)).operations.length, 3);
    await unlink(script);
    await assert.rejects(plan('update', receipt), /Restore missing/);
    const restore = await plan('restore', receipt);
    assert.equal(restore.operations.length, 1);
    await applyPlan(context, restore, prepared, () => {});
    assert.equal((await stat(script)).mode & 0o7777, 0o700);
    receipt = await readReceipt(context);
    const rollback = await planRollback(context, receipt);
    await applyPlan(context, rollback, rollback.prepared, () => {});
    await assert.rejects(stat(script), { code: 'ENOENT' });
    assert.equal(await hasJournal(home), false);
  });
});

test('failed installation restores files, first directories, and receipt', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  const install = await plan('install', null);
  const failure = new Error('injected pre-commit verification failure');
  await assert.rejects(applyPlan(context, install, prepared, () => { throw failure; }), failure);
  assert.deepEqual(await readdir(home), ['bin']);
  assert.equal(await readReceipt(context), null);
  assert.equal(await readRecovery(context), null);
});

test('another open file description cannot acquire either lock while writing', async (t) => {
  const { home } = await fixture(t);
  await withLocks(home, [], 'exclusive', async () => {
    await assert.rejects(withLocks(home, [], 'shared', () => {}), /holds the lock/);
    await assert.rejects(withLocks(home, [], 'exclusive', () => {}), /holds the lock/);
  });
  assert.equal(await withLocks(home, [], 'shared', () => 42), 42);
});

test('matching unmanaged bytes cannot be adopted', async (t) => {
  const { prepared, plan, script } = await fixture(t);
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, prepared.get('babysit-pr/scripts/pr-wait'), { mode: 0o700 });
  await assert.rejects(plan('install', null), /Foreign file/);
});

const crashWorker = `
import { buildPlan, discoverClients } from './installer/plan.mjs';
import { loadRelease, prepareSelection } from './installer/release.mjs';
import { withLocks } from './installer/state.mjs';
import { applyPlan, readReceipt, readRecovery, recover } from './installer/transaction.mjs';
const env = process.env;
const home = env.HOME;
const [phase, command, suffix] = process.argv.slice(1);
const clients = await discoverClients(env, []);
const release = await loadRelease();
const context = { env, home, clients, release, hook: (label, path) => {
  if (label === phase && (!suffix || path?.endsWith(suffix))) process.kill(process.pid, 'SIGKILL');
}};
await withLocks(home, [], 'exclusive', async () => {
  if (command === 'recover') {
    await recover(context, await readRecovery(context));
    return;
  }
  const prepared = await prepareSelection(release, ['babysit-pr']);
  const plan = await buildPlan({ ...context, action: command, receipt: await readReceipt(context), prepared,
    selection: [{ client: 'codex', scope: 'user', id: 'babysit-pr' }] });
  await applyPlan(context, plan, prepared, () => {});
});
`;

function crash(context, phase, command = 'install', suffix = '') {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashWorker, phase, command, suffix],
    { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('recovery retries after SIGKILL before and after the return to prepare', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'applied-file');
  crash(context, 'recovered-dir', 'recover');
  crash(context, 'recovered-prepare', 'recover');
  await withLocks(home, [], 'exclusive', async () => {
    await recover(context, await readRecovery(context));
  });
  assert.deepEqual(await readdir(home), ['bin']);
  assert.equal(await readReceipt(context), null);
  assert.equal(await hasJournal(home), false);
});

test('SIGKILL after receipt commit retains the installed mode and only finishes cleanup', async (t) => {
  const { context, home, script } = await fixture(t);
  crash(context, 'receipt');
  await withLocks(home, [], 'exclusive', async () => {
    const recovery = await readRecovery(context);
    assert.equal(recovery.committed, true);
    await recover(context, recovery);
  });
  assert.equal((await stat(script)).mode & 0o7777, 0o700);
  assert.equal((await readReceipt(context)).entries.length, 1);
  assert.equal(await hasJournal(home), false);
});

test('trusted schema 1 mode updates and rolls back while the same mode in schema 2 is a local edit', async (t) => {
  const { context, home, prepared, plan, script } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const receipt = await readReceipt(context);
  await chmod(script, 0o600);
  assert.match((await verifyEntries(context, receipt.entries)).problems[0], /режим/);
  await assert.rejects(plan('update', receipt), /local edit/);
  const old = structuredClone(receipt);
  old.entries[0].manifestSchema = 1;
  old.entries[0].release = '0.0.0-preview.1';
  old.entries[0].version = '0.0.0-preview.1';
  old.entries[0].files.find(({ path }) => path === 'scripts/pr-wait').mode = '0600';
  await writeFile(statePaths(home).receipt, encode(old));
  assert.deepEqual((await verifyEntries(context, (await readReceipt(context)).entries)).problems, []);
  const update = await plan('update', old);
  assert.deepEqual(update.operations.map((op) => [op.before.mode, op.after.mode]), [['0600', '0700']]);
  await applyPlan(context, update, prepared, () => {});
  const rollback = await planRollback(context, await readReceipt(context));
  await applyPlan(context, rollback, rollback.prepared, () => {});
  assert.equal((await stat(script)).mode & 0o7777, 0o600);
  assert.deepEqual((await verifyEntries(context, (await readReceipt(context)).entries)).problems, []);
});

test('updates and rolls back a legacy Architecture Patterns receipt without LICENSE', async (t) => {
  for (const manifestSchema of [1, 2]) {
    await t.test('manifest schema ' + manifestSchema, async (subtest) => {
      const { context, home } = await fixture(subtest);
      const id = 'architecture-patterns';
      const selection = [{ client: 'codex', scope: 'user', id }];
      const prepared = await prepareSelection(context.release, [id]);
      const plan = (action, receipt) => buildPlan({ ...context, action, receipt, prepared, selection });
      const license = join(home, '.agents/skills', id, 'LICENSE');
      const body = prepared.get(id + '/LICENSE');
      await applyPlan(context, await plan('install', null), prepared, () => {});
      const old = await readReceipt(context);
      const entry = old.entries[0];
      entry.manifestSchema = manifestSchema;
      entry.release = entry.version = '0.0.0-preview.1';
      entry.files = entry.files.filter(({ path }) => path !== 'LICENSE');
      await writeFile(statePaths(home).receipt, encode(old));
      await writeFile(license, body);
      await assert.rejects(plan('update', await readReceipt(context)), /Foreign file or local edit/);
      assert.deepEqual(await readFile(license), body);
      await unlink(license);
      const update = await plan('update', await readReceipt(context));
      assert.equal(update.operations.length, 1);
      await applyPlan(context, update, prepared, () => {});
      assert.deepEqual(await readFile(license), body);
      assert.equal((await stat(license)).mode & 0o7777, 0o600);
      const current = await readReceipt(context);
      await writeFile(license, 'local edit');
      await assert.rejects(planRollback(context, current), /Local change prevents rollback/);
      assert.equal(await readFile(license, 'utf8'), 'local edit');
      await writeFile(license, body);
      const rollback = await planRollback(context, current);
      await applyPlan(context, rollback, rollback.prepared, () => {});
      await assert.rejects(stat(license), { code: 'ENOENT' });
      assert.deepEqual((await readReceipt(context)).entries, old.entries);
    });
  }
});

test('SIGKILL after the first service or target directory leaves a recoverable journal', async (t) => {
  for (const phase of ['service-dir', 'target-dir']) {
    await t.test(phase, async (subtest) => {
      const { context, home } = await fixture(subtest);
      crash(context, phase);
      assert.equal(await hasJournal(home), true);
      await withLocks(home, [], 'exclusive', async () => recover(context, await readRecovery(context)));
      assert.deepEqual(await readdir(home), ['bin']);
    });
  }
});

test('interruption before publication leaves only an inert temporary file', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  crash(context, 'before-publication');
  assert.equal(await hasJournal(home), false);
  assert.equal((await readdir(home)).filter((name) => name.startsWith('.ks-kit-journal.')).length, 1);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  assert.equal((await readReceipt(context)).entries.length, 1);
});

test('interruption immediately after link is recoverable from the known journal twin', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'after-publication');
  const recovery = await readRecovery(context);
  assert.ok(recovery.twin);
  await recover(context, recovery);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('interruption during replacement keeps a known temporary file recoverable', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'before-rename', 'install', '/LICENSE');
  assert.equal((await readRecovery(context)).value.phase, 'apply');
  await recover(context, await readRecovery(context));
  assert.deepEqual(await readdir(home), ['bin']);
});

test('restrictive umask still creates private and traversable directories', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  const install = await plan('install', null);
  const previous = process.umask(0o700);
  try {
    await applyPlan(context, install, prepared, () => {});
  } finally {
    process.umask(previous);
  }
  assert.equal((await stat(statePaths(home).state)).mode & 0o7777, 0o700);
  assert.equal(await hasJournal(home), false);
});

test('existing shared templates parent is compatible with private state', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await mkdir(join(home, '.ks-kit/templates'), { recursive: true, mode: 0o755 });
  assert.equal(await readReceipt(context), null);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  assert.equal((await stat(join(home, '.ks-kit'))).mode & 0o7777, 0o755);
  assert.equal((await stat(statePaths(home).state)).mode & 0o7777, 0o700);
});

test('rollback and recovery both stop at nested network mounts', async (t) => {
  const { context, prepared, plan, home, script } = await fixture(t);
  const mountinfo = '10 1 0:1 / / rw - ext4 root rw\n' +
    '11 10 0:2 / ' + join(home, '.agents') + ' rw - nfs remote rw\n';
  crash(context, 'applied-file');
  const recovery = await readRecovery(context);
  await assert.rejects(recover({ ...context, mountinfo }, recovery), /Unsupported network filesystem/);
  assert.equal(await hasJournal(home), true);
  await recover(context, recovery);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await assert.rejects(planRollback({ ...context, mountinfo }, await readReceipt(context)), /Unsupported network filesystem/);
  assert.equal((await stat(script)).mode & 0o7777, 0o700);
});

test('replacement preserves a file that appears after the temporary file is ready', async (t) => {
  const { context, prepared, plan, home } = await fixture(t);
  const pending = await plan('install', null);
  const late = pending.operations[0].path;
  const hook = async (label, path) => {
    if (label === 'before-rename' && path === late) await writeFile(late, 'late change', { mode: 0o600 });
  };
  await assert.rejects(applyPlan({ ...context, hook }, pending, prepared, () => {}), /File changed/);
  assert.equal((await readFile(late)).toString(), 'late change');
  assert.equal(await hasJournal(home), true);
});

test('ENOSPC before snapshot fchmod leaves no journal under restrictive umask', async (t) => {
  const { context, prepared, plan, home } = await fixture(t);
  const install = await plan('install', null);
  const failure = Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' });
  const hook = (label, path) => {
    if (label === 'temporary-opened' && path.includes('/snapshot.')) throw failure;
  };
  const mask = process.umask(0o700);
  try {
    await assert.rejects(applyPlan({ ...context, hook }, install, prepared, () => {}), failure);
  } finally {
    process.umask(mask);
  }
  assert.deepEqual(await readdir(home), ['bin']);
  assert.equal(await hasJournal(home), false);
});

test('created directories clear inherited setgid and remain rollbackable', async (t) => {
  const { context, prepared, plan, home } = await fixture(t);
  const agentDir = join(home, '.agents');
  await mkdir(agentDir);
  await chmod(agentDir, 0o2700);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  assert.equal((await stat(join(agentDir, 'skills'))).mode & 0o7777, 0o700);
  const rollback = await planRollback(context, await readReceipt(context));
  await applyPlan(context, rollback, rollback.prepared, () => {});
  assert.deepEqual(await readdir(agentDir), []);
  assert.equal((await stat(agentDir)).mode & 0o7777, 0o2700);
});

function asLegacy010(value) {
  const legacy = JSON.parse(JSON.stringify(value)
    .replaceAll('ks-kit-bundled', 'k-skills-bundled')
    .replaceAll('/.ks-kit', '/.k-skills')
    .replaceAll('.ks-kit/', '.k-skills/')
    .replaceAll('.ks-kit-journal', '.k-skills-journal'));
  if (Array.isArray(legacy.affectedDirs)) {
    legacy.affectedDirs = [...legacy.affectedDirs].sort((a, b) => a.length - b.length || a.localeCompare(b));
  }
  return legacy;
}

async function relocateToLegacyHome(home) {
  const rewriteName = async (from, to) => {
    try {
      await rename(from, to);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
  const currentState = join(home, '.ks-kit/state');
  const snapshots = [];
  try {
    for (const name of await readdir(currentState)) {
      if (!name.startsWith('snapshot.') || !name.endsWith('.json')) continue;
      const path = join(currentState, name);
      snapshots.push([path, asLegacy010(parseStrictJson(await readFile(path), { canonical: true }))]);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const hashes = new Map();
  for (const [path, snapshot] of snapshots) {
    await writeFile(path, encode(snapshot), { mode: 0o600 });
    hashes.set(snapshot.txId, digest(encode(snapshot)));
  }
  for (const [path, snapshot] of snapshots) {
    if (!snapshot.before || !hashes.has(snapshot.before.txId)) continue;
    snapshot.before.snapshotHash = hashes.get(snapshot.before.txId);
    await writeFile(path, encode(snapshot), { mode: 0o600 });
    hashes.set(snapshot.txId, digest(encode(snapshot)));
  }
  try {
    const receiptPath = join(currentState, 'receipt.json');
    const receipt = asLegacy010(parseStrictJson(await readFile(receiptPath), { canonical: true }));
    receipt.snapshotHash = hashes.get(receipt.txId);
    await writeFile(receiptPath, encode(receipt), { mode: 0o600 });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    const journalPath = join(home, '.ks-kit-journal.json');
    const journal = asLegacy010(parseStrictJson(await readFile(journalPath), { canonical: true }));
    if (journal.before) journal.before.snapshotHash = hashes.get(journal.before.txId);
    if (hashes.has(journal.txId)) {
      journal.snapshotHash = hashes.get(journal.txId);
      if (journal.after) journal.after.snapshotHash = journal.snapshotHash;
    }
    await writeFile(journalPath, encode(journal), { mode: 0o600 });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temps = [];
  const collect = async (dir) => {
    try {
      for (const name of await readdir(dir)) {
        if (name.startsWith('.ks-kit-journal.') && name.endsWith('.tmp')) temps.push(join(dir, name));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
  await collect(home);
  await collect(currentState);
  for (const path of temps) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const hashed = /^\.ks-kit-journal\.([a-f0-9-]{36})\.([a-f0-9]{20})\.tmp$/.exec(name);
    let next = name.replace('.ks-kit-journal.', '.k-skills-journal.');
    if (hashed && path.includes('/.ks-kit/')) {
      const current = path.endsWith(digest(join(home, '.ks-kit/state/receipt.json')).slice(0, 20) + '.tmp') ?
        join(home, '.ks-kit/state/receipt.json') :
        join(home, '.ks-kit/state/snapshot.' + hashed[1] + '.json');
      next = '.k-skills-journal.' + hashed[1] + '.' + digest(current.replace('/.ks-kit/', '/.k-skills/')).slice(0, 20) + '.tmp';
    } else if (hashed) {
      next = '.k-skills-journal.' + hashed[1] + '.' +
        digest(join(home, '.k-skills-journal.json')).slice(0, 20) + '.tmp';
    }
    await rewriteName(path, join(path.slice(0, path.lastIndexOf('/')), next));
  }
  await rewriteName(join(home, '.ks-kit-journal.json'), join(home, '.k-skills-journal.json'));
  try {
    await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await rewriteName(join(home, '.ks-kit/state'), join(home, '.k-skills/state'));
  await rewriteName(join(home, '.ks-kit/templates'), join(home, '.k-skills/templates'));
  try {
    await rmdir(join(home, '.ks-kit'));
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
  }
}

test('mixed legacy state and an existing current service directory are rejected', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  await mkdir(join(home, '.ks-kit'));
  await assert.rejects(readReceipt(context), /одновременно/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
});

test('legacy 0.1.0 state is adopted before receipt reads and verification', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].source, 'ks-kit-bundled');
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
  await assert.rejects(stat(join(home, '.k-skills')), { code: 'ENOENT' });
  const report = await verifyEntries(context, receipt.entries);
  assert.deepEqual(report.problems, []);
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('legacy interrupted journal is visible and recoverable after adoption', async (t) => {
  const { context, home, script } = await fixture(t);
  crash(context, 'applied-file');
  await relocateToLegacyHome(home);
  const journal = parseStrictJson(await readFile(join(home, '.k-skills-journal.json')), { canonical: true });
  assert.equal(journal.createdServiceDirs.some((dir) => dir.endsWith('/.k-skills')), true);
  assert.equal(await hasJournal(home), true);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  await assert.rejects(stat(script), { code: 'ENOENT' });
});

test('legacy service-dir interruption removes the installer-created empty .k-skills directory', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'service-dir');
  await relocateToLegacyHome(home);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('legacy state-dir interruption removes the installer-created empty .k-skills directories', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'service-dir', 'install', '/.ks-kit/state');
  await relocateToLegacyHome(home);
  assert.equal((await readdir(join(home, '.k-skills/state'))).length, 0);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('native service-dir recovery leaves an unrelated empty .k-skills directory', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  crash(context, 'service-dir');
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await stat(join(home, '.k-skills'))).isDirectory(), true);
  assert.deepEqual((await readdir(home)).sort(), ['.k-skills', 'bin']);
});

async function markLegacyHomePreexisting(home, extra = []) {
  const drop = new Set([join(home, '.k-skills'), join(home, '.ks-kit'), ...extra]);
  const strip = (dirs) => (dirs ?? []).filter((dir) => !drop.has(dir));
  const hashes = new Map();
  const state = join(home, '.k-skills/state');
  try {
    for (const name of await readdir(state)) {
      if (!name.startsWith('snapshot.') || !name.endsWith('.json')) continue;
      const path = join(state, name);
      const snapshot = parseStrictJson(await readFile(path), { canonical: true });
      snapshot.createdServiceDirs = strip(snapshot.createdServiceDirs);
      snapshot.affectedDirs = [...new Set(snapshot.affectedDirs.filter((dir) => !drop.has(dir)))]
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
      await writeFile(path, encode(snapshot), { mode: 0o600 });
      hashes.set(snapshot.txId, digest(encode(snapshot)));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    const receiptPath = join(state, 'receipt.json');
    const receipt = parseStrictJson(await readFile(receiptPath), { canonical: true });
    if (hashes.has(receipt.txId)) receipt.snapshotHash = hashes.get(receipt.txId);
    await writeFile(receiptPath, encode(receipt), { mode: 0o600 });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    const journalPath = join(home, '.k-skills-journal.json');
    const journal = parseStrictJson(await readFile(journalPath), { canonical: true });
    journal.createdServiceDirs = strip(journal.createdServiceDirs);
    journal.affectedDirs = [...new Set(journal.affectedDirs.filter((dir) => !drop.has(dir)))]
      .sort((a, b) => a.length - b.length || a.localeCompare(b));
    if (journal.before) journal.before.snapshotHash = hashes.get(journal.before.txId) ?? journal.before.snapshotHash;
    if (hashes.has(journal.txId)) {
      journal.snapshotHash = hashes.get(journal.txId);
      if (journal.after) journal.after.snapshotHash = journal.snapshotHash;
    }
    await writeFile(journalPath, encode(journal), { mode: 0o600 });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

test('adoption keeps a pre-existing HOME/.k-skills directory after moving installer state', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  await markLegacyHomePreexisting(home);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].source, 'ks-kit-bundled');
  assert.equal((await stat(join(home, '.k-skills'))).isDirectory(), true);
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('legacy recovery keeps a pre-existing HOME/.k-skills directory and removes adoption leftovers', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  crash(context, 'applied-file');
  await relocateToLegacyHome(home);
  await markLegacyHomePreexisting(home);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await stat(join(home, '.k-skills'))).isDirectory(), true);
  assert.deepEqual((await readdir(home)).sort(), ['.k-skills', 'bin']);
});

test('legacy interrupted reinstall is recoverable after adoption', async (t) => {
  const { context, home, prepared, plan, script } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  const recovery = await readRecovery(context);
  assert.equal(recovery.committed, false);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await stat(script)).mode & 0o7777, 0o700);
  assert.equal((await readReceipt(context)).entries[0].source, 'ks-kit-bundled');
});

test('legacy receipt temporary file is cleaned after adoption', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'temporary-opened', 'install', '/receipt.json');
  await relocateToLegacyHome(home);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('interrupted adoption keeps the previous snapshot readable', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const snapshots = (await readdir(join(home, '.k-skills/state')))
    .filter((name) => name.startsWith('snapshot.'));
  const before = await readFile(join(home, '.k-skills/state', snapshots[0]));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    fs.open = async (path, flags, mode) => {
      if (String(path).includes('/snapshot.') && String(path).endsWith('.ks-kit-adopt.tmp')) {
        process.kill(process.pid, 'SIGKILL');
      }
      return open(path, flags, mode);
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const moved = join(home, '.ks-kit/state', snapshots[0]);
  assert.deepEqual(await readFile(moved), before);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].source, 'ks-kit-bundled');
  assert.equal(await rollbackAvailable(context, receipt), true);
});

async function workspaceFixture(t, relativeRoot) {
  const home = await mkdtemp(join(tmpdir(), 'ks-kit-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin', 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const workspace = join(home, relativeRoot);
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH };
  const clients = await discoverClients(env, [{ client: 'codex', scope: 'workspace', root: workspace }]);
  const release = await loadRelease();
  const context = { home, clients, release, env };
  const selection = [{ client: 'codex', scope: 'workspace', id: 'babysit-pr' }];
  const prepared = await prepareSelection(release, ['babysit-pr']);
  await applyPlan(context, await buildPlan({ ...context, action: 'install', receipt: null, prepared, selection }),
    prepared, () => {});
  return { context, home, workspace };
}

test('legacy workspace named .k-skills keeps its root after adoption', async (t) => {
  const { context, workspace } = await workspaceFixture(t, join('project', '.k-skills'));
  await relocateToLegacyHome(context.home);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].root, workspace);
  assert.equal(receipt.entries[0].source, 'ks-kit-bundled');
  assert.equal((await stat(join(workspace, '.agents/skills/babysit-pr/scripts/pr-wait'))).mode & 0o7777, 0o700);
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('legacy workspace under project/.k-skills/templates keeps rollback after adoption', async (t) => {
  const { context, workspace } = await workspaceFixture(t, join('project', '.k-skills', 'templates'));
  await relocateToLegacyHome(context.home);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].root, workspace);
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('native workspace under project/.k-skills/templates stays rollbackable after verify reads', async (t) => {
  const { context, workspace } = await workspaceFixture(t, join('project', '.k-skills', 'templates'));
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].root, workspace);
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('workspace under HOME/.k-skills/project stays in place after adoption', async (t) => {
  const { context, home, workspace } = await workspaceFixture(t, join('.k-skills', 'project'));
  await relocateToLegacyHome(home);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].root, workspace);
  assert.equal((await stat(join(workspace, '.agents/skills/babysit-pr/scripts/pr-wait'))).mode & 0o7777, 0o700);
  await assert.rejects(stat(join(home, '.ks-kit/project')), { code: 'ENOENT' });
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('adoption cleanup leaves unrelated HOME files intact', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const notes = join(home, 'my-notes.ks-kit-adopt.tmp');
  await writeFile(notes, 'keep\n');
  await readReceipt(context);
  assert.equal(await readFile(notes, 'utf8'), 'keep\n');
});

test('native snapshot hash mismatch stays detectable after adoption reads', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const receipt = await readReceipt(context);
  const snapshotPath = statePaths(home).snapshot(receipt.txId);
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdTargetDirs = [];
  snapshot.affectedDirs = [...new Set([home, statePaths(home).state,
    ...snapshot.operations.map(({ path }) => dirname(path)),
    ...snapshot.createdServiceDirs.flatMap((dir) => [dir, dirname(dir)])])]
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  await assert.rejects(planRollback(context, receipt), /Missing or damaged snapshot/);
  const after = await readReceipt(context);
  assert.equal(after.snapshotHash, receipt.snapshotHash);
  await assert.rejects(planRollback(context, after), /Missing or damaged snapshot/);
  await assert.rejects(rollbackAvailable(context, after), /Missing or damaged snapshot/);
});

test('legacy snapshot hash mismatch stays detectable after adoption', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receiptPath = join(home, '.k-skills/state/receipt.json');
  const receipt = parseStrictJson(await readFile(receiptPath), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state', 'snapshot.' + receipt.txId + '.json');
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdTargetDirs = [];
  snapshot.affectedDirs = [...new Set([home, join(home, '.k-skills/state'),
    ...snapshot.operations.map(({ path }) => dirname(path)),
    ...snapshot.createdServiceDirs.flatMap((dir) => [dir, dirname(dir)])])]
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  const kept = parseStrictJson(await readFile(receiptPath), { canonical: true });
  assert.equal(kept.snapshotHash, receipt.snapshotHash);
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
});

test('failed legacy hash check leaves the 0.1.0 journal in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'applied-file');
  await relocateToLegacyHome(home);
  const journalPath = join(home, '.k-skills-journal.json');
  const journal = parseStrictJson(await readFile(journalPath), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state', 'snapshot.' + journal.txId + '.json');
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdTargetDirs = [];
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal((await stat(journalPath)).isFile(), true);
  await assert.rejects(stat(join(home, '.ks-kit-journal.json')), { code: 'ENOENT' });
  assert.equal((await stat(join(home, '.k-skills/state', 'snapshot.' + journal.txId + '.json'))).isFile(), true);
});

test('interrupted adoption can resume after the receipt rewrite', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    fs.open = async (path, flags, mode) => {
      if (String(path).endsWith('/.ks-kit-journal.json.ks-kit-adopt.tmp')) process.kill(process.pid, 'SIGKILL');
      return open(path, flags, mode);
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await readReceipt(context)).entries[0].source, 'ks-kit-bundled');
});

test('native verify leaves an unrelated HOME/.k-skills/templates tree in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const notes = join(home, '.k-skills/templates/notes');
  await mkdir(join(home, '.k-skills/templates'), { recursive: true, mode: 0o700 });
  await writeFile(notes, 'unrelated');
  await readReceipt(context);
  assert.equal(await readFile(notes, 'utf8'), 'unrelated');
});

test('adoption keeps an explicitly selected workspace at HOME/.k-skills/templates', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const workspace = join(home, '.k-skills/templates');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(join(workspace, 'project.txt'), 'project');
  const { adoptLegacyHome } = await import('../../installer/state.mjs');
  await adoptLegacyHome(home, [workspace]);
  assert.equal(await readFile(join(workspace, 'project.txt'), 'utf8'), 'project');
  await assert.rejects(stat(join(home, '.ks-kit/templates/project.txt')), { code: 'ENOENT' });
});

test('verify leaves unrelated journal-looking HOME files and an empty .k-skills directory', async (t) => {
  const { context, home } = await fixture(t);
  const dashed = join(home, '.k-skills-journal.------------------------------------.tmp');
  const shaped = join(home, '.k-skills-journal.12345678-1234-1234-1234-123456789abc.tmp');
  await writeFile(dashed, 'notes');
  await writeFile(shaped, 'unrelated');
  await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  await readReceipt(context);
  assert.equal(await readFile(dashed, 'utf8'), 'notes');
  assert.equal(await readFile(shaped, 'utf8'), 'unrelated');
  assert.equal((await stat(join(home, '.k-skills'))).isDirectory(), true);
});

test('legacy workspace at HOME/.k-skills/templates stays in place after adoption', async (t) => {
  const { context, home, workspace } = await workspaceFixture(t, join('.k-skills', 'templates'));
  await relocateToLegacyHome(home);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].root, workspace);
  assert.equal((await stat(join(workspace, '.agents/skills/babysit-pr/scripts/pr-wait'))).mode & 0o7777, 0o700);
  await assert.rejects(stat(join(home, '.ks-kit/templates')), { code: 'ENOENT' });
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('legacy user templates stay in place when they are not installer-owned', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const templates = join(home, '.k-skills/templates');
  await mkdir(templates, { mode: 0o700 });
  await writeFile(join(templates, 'keep.txt'), 'templates\n');
  await readReceipt(context);
  assert.equal(await readFile(join(templates, 'keep.txt'), 'utf8'), 'templates\n');
  await assert.rejects(stat(join(home, '.ks-kit/templates/keep.txt')), { code: 'ENOENT' });
});

test('native workspace named project/.k-skills-journal stays rollbackable after verify reads', async (t) => {
  const { context, workspace } = await workspaceFixture(t, join('project', '.k-skills-journal'));
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries[0].root, workspace);
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('adoption leaves unrelated HOME journal-prefix files intact', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const legacyNotes = join(home, '.k-skills-journal.personal-notes');
  const currentNotes = join(home, '.ks-kit-journal.personal-notes');
  await writeFile(legacyNotes, 'my notes');
  await writeFile(currentNotes, 'separate notes');
  await readReceipt(context);
  assert.equal(await readFile(legacyNotes, 'utf8'), 'my notes');
  assert.equal(await readFile(currentNotes, 'utf8'), 'separate notes');
});

test('legacy snapshot temporary file is cleaned after adoption', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'before-rename');
  await relocateToLegacyHome(home);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('verify leaves unowned HOME/.k-skills state and templates in place', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.k-skills/templates'), { mode: 0o700 });
  await writeFile(join(home, '.k-skills/state/essay.txt'), 'user files');
  await writeFile(join(home, '.k-skills/templates/notes.txt'), 'user template');
  await readReceipt(context);
  assert.equal(await readFile(join(home, '.k-skills/state/essay.txt'), 'utf8'), 'user files');
  assert.equal(await readFile(join(home, '.k-skills/templates/notes.txt'), 'utf8'), 'user template');
  await assert.rejects(stat(join(home, '.ks-kit/state/essay.txt')), { code: 'ENOENT' });
});

test('verify leaves an unrelated hashed journal temporary file in an empty HOME', async (t) => {
  const { context, home } = await fixture(t);
  const hashed = join(home, '.k-skills-journal.12345678-1234-1234-1234-123456789abc.' +
    digest(join(home, '.k-skills-journal.json')).slice(0, 20) + '.tmp');
  const adopt = join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp');
  await writeFile(hashed, 'b');
  await writeFile(adopt, 'a');
  await readReceipt(context);
  assert.equal(await readFile(hashed, 'utf8'), 'b');
  assert.equal(await readFile(adopt, 'utf8'), 'a');
});

test('legacy journal hashed temporary file is cleaned after adoption recovery', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'before-rename', 'install', '.ks-kit-journal.json');
  await relocateToLegacyHome(home);
  const hashed = (await readdir(home)).find((name) =>
    /^\.k-skills-journal\.[a-f0-9-]{36}\.[a-f0-9]{20}\.tmp$/.test(name));
  assert.ok(hashed);
  assert.equal(hashed.endsWith(digest(join(home, '.k-skills-journal.json')).slice(0, 20) + '.tmp'), true);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('interrupted adoption can resume after the journal rewrite', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      const result = await rename(from, to);
      if (String(from).endsWith('/.ks-kit-journal.json.ks-kit-adopt.tmp')) process.kill(process.pid, 'SIGKILL');
      return result;
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await readReceipt(context)).entries[0].source, 'ks-kit-bundled');
});

test('adoption rejects a completed 0.1.0 install beside an empty pre-existing .ks-kit directory', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  await mkdir(join(home, '.ks-kit'), { mode: 0o700 });
  await assert.rejects(readReceipt(context), /одновременно/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  assert.equal((await readdir(join(home, '.ks-kit'))).length, 0);
});

test('adoption does not merge a 0.1.0 install into an interrupted native transaction', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  crash(context, 'service-dir');
  const journal = await readFile(join(home, '.ks-kit-journal.json'));
  await rename(join(home, '.ks-kit-journal.json'), join(home, 'saved-native-journal.json'));
  try {
    await rename(join(home, '.ks-kit'), join(home, 'saved-native-kit'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  await rename(join(home, 'saved-native-journal.json'), join(home, '.ks-kit-journal.json'));
  try {
    await rename(join(home, 'saved-native-kit'), join(home, '.ks-kit'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  assert.deepEqual(await readFile(join(home, '.ks-kit-journal.json')), journal);
  await assert.rejects(readReceipt(context), /журнал|одновременно/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
});

test('interrupted adoption of an empty 0.1.0 receipt can resume after the snapshot rewrite', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const rollback = await planRollback(context, await readReceipt(context));
  await applyPlan(context, rollback, rollback.prepared, () => {});
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      const result = await rename(from, to);
      if (String(from).includes('/snapshot.') && String(from).endsWith('.ks-kit-adopt.tmp')) process.kill(process.pid, 'SIGKILL');
      return result;
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  const receipt = await readReceipt(context);
  assert.deepEqual(receipt.entries, []);
  assert.equal(await rollbackAvailable(context, receipt), true);
});

test('adoption rejects a damaged nested snapshot hash behind an empty 0.1.0 receipt', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const rollback = await planRollback(context, await readReceipt(context));
  await applyPlan(context, rollback, rollback.prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json');
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.before.snapshotHash = '0'.repeat(64);
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  await assert.rejects(stat(join(home, '.ks-kit/state/receipt.json')), { code: 'ENOENT' });
});

test('native prepare recovery leaves an unrelated empty .k-skills directory', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  crash(context, 'prepare');
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal((await stat(join(home, '.k-skills'))).isDirectory(), true);
  assert.deepEqual((await readdir(home)).sort(), ['.k-skills', 'bin']);
});

test('native recovery leaves a pre-existing empty .ks-kit directory', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.ks-kit'), { mode: 0o700 });
  await mkdir(join(home, '.k-skills'), { mode: 0o700 });
  crash(context, 'applied-file');
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal((await stat(join(home, '.ks-kit'))).isDirectory(), true);
  assert.equal((await stat(join(home, '.k-skills'))).isDirectory(), true);
});

test('verify leaves an unowned snapshot-like file in HOME/.k-skills/state', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  await writeFile(join(home, '.k-skills/state/snapshot.notes.json'), '{}\n');
  await readReceipt(context);
  assert.equal(await readFile(join(home, '.k-skills/state/snapshot.notes.json'), 'utf8'), '{}\n');
  await assert.rejects(stat(join(home, '.ks-kit/state/snapshot.notes.json')), { code: 'ENOENT' });
});

test('completed 0.1.0 adoption leaves an unrelated HOME adoption marker in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, 'personal notes\n');
  await readReceipt(context);
  assert.equal(await readFile(pending, 'utf8'), 'personal notes\n');
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('adoption leaves unrelated hashed and exact adopt temporary files after a completed 0.1.0 install', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const hashed = join(home, '.k-skills-journal.12345678-1234-1234-1234-123456789abc.' +
    digest(join(home, '.k-skills-journal.json')).slice(0, 20) + '.tmp');
  const adopt = join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp');
  await writeFile(hashed, 'personal\n');
  await writeFile(adopt, 'personal\n');
  await readReceipt(context);
  assert.equal(await readFile(hashed, 'utf8'), 'personal\n');
  assert.equal(await readFile(adopt, 'utf8'), 'personal\n');
});

test('verify leaves an unrelated HOME adoption marker in place', async (t) => {
  const { context, home } = await fixture(t);
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, 'personal notes\n');
  await readReceipt(context);
  assert.equal(await readFile(pending, 'utf8'), 'personal notes\n');
});

test('native recovery leaves an unrelated HOME adoption marker in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'applied-file');
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, 'personal notes\n');
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await readFile(pending, 'utf8'), 'personal notes\n');
});

test('a copied transaction id in a HOME adoption marker does not skip a damaged 0.1.0 snapshot check', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json');
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdServiceDirs = [...snapshot.createdServiceDirs, '/tmp/not-a-real-dir'];
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, encode({ schema: 1, txId: receipt.txId }), { mode: 0o600 });
  await chmod(pending, 0o600);
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  assert.equal(await readFile(pending, 'utf8'), encode({ schema: 1, txId: receipt.txId }).toString());
});

test('a 0600 installer-shaped HOME adoption marker does not skip a damaged 0.1.0 snapshot check', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json');
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdServiceDirs = [...snapshot.createdServiceDirs, '/tmp/not-a-real-dir'];
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, encode({ schema: 1 }), { mode: 0o600 });
  await chmod(pending, 0o600);
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  assert.equal(await readFile(pending, 'utf8'), encode({ schema: 1 }).toString());
});

test('native recovery leaves a 0600 installer-shaped HOME adoption marker in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'applied-file');
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, encode({ schema: 1 }), { mode: 0o600 });
  await chmod(pending, 0o600);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await readFile(pending, 'utf8'), encode({ schema: 1 }).toString());
});

test('an unrelated HOME adoption marker does not skip a damaged 0.1.0 snapshot check', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json');
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdServiceDirs = [...snapshot.createdServiceDirs, '/tmp/not-a-real-dir'];
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  await writeFile(join(home, '.ks-kit-adopt.pending'), 'personal notes\n');
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  assert.equal(await readFile(join(home, '.ks-kit-adopt.pending'), 'utf8'), 'personal notes\n');
});

test('a leftover legacy journal does not block a completed native install', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const donor = await mkdtemp(join(tmpdir(), 'ks-kit-donor-'));
  t.after(() => rm(donor, { recursive: true, force: true }));
  await mkdir(join(donor, 'bin'));
  await writeFile(join(donor, 'bin', 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const donorEnv = { ...process.env, HOME: donor, PATH: join(donor, 'bin') + ':' + process.env.PATH };
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { buildPlan, discoverClients } from ${JSON.stringify(new URL('../../installer/plan.mjs', import.meta.url).href)};
    import { loadRelease, prepareSelection } from ${JSON.stringify(new URL('../../installer/release.mjs', import.meta.url).href)};
    import { withLocks } from ${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)};
    import { applyPlan } from ${JSON.stringify(new URL('../../installer/transaction.mjs', import.meta.url).href)};
    const home = process.env.HOME;
    const clients = await discoverClients(process.env, []);
    const release = await loadRelease();
    const context = { home, clients, release, env: process.env, hook(label) {
      if (label === 'prepare') process.kill(process.pid, 'SIGKILL');
    }};
    await withLocks(home, [], 'exclusive', async () => {
      const prepared = await prepareSelection(release, ['babysit-pr']);
      await applyPlan(context, await buildPlan({ ...context, action: 'install', receipt: null, prepared,
        selection: [{ client: 'codex', scope: 'user', id: 'babysit-pr' }] }), prepared, () => {});
    });
  `], { env: donorEnv, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  await relocateToLegacyHome(donor);
  await writeFile(join(home, '.k-skills-journal.json'), await readFile(join(donor, '.k-skills-journal.json')), { mode: 0o600 });
  assert.equal((await readReceipt(context)).entries[0].source, 'ks-kit-bundled');
  assert.equal(await readRecovery(context), null);
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
  assert.equal((await stat(join(home, '.k-skills-journal.json'))).isFile(), true);
});

test('legacy recovery leaves a pre-existing empty .ks-kit directory', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'prepare');
  await relocateToLegacyHome(home);
  await mkdir(join(home, '.ks-kit'), { mode: 0o700 });
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal((await stat(join(home, '.ks-kit'))).isDirectory(), true);
});

test('unowned HOME/.k-skills/state files do not block native recovery', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  await writeFile(join(home, '.k-skills/state/essay.txt'), 'user files');
  crash(context, 'applied-file');
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await readFile(join(home, '.k-skills/state/essay.txt'), 'utf8'), 'user files');
  assert.equal(await hasJournal(home), false);
});

test('adoption leaves unowned files beside a completed 0.1.0 state tree', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  await writeFile(join(home, '.k-skills/state/essay.txt'), 'user files');
  await mkdir(join(home, '.k-skills/templates'), { recursive: true, mode: 0o700 });
  await writeFile(join(home, '.k-skills/templates/notes.txt'), 'user template');
  await readReceipt(context);
  assert.equal(await readFile(join(home, '.k-skills/state/essay.txt'), 'utf8'), 'user files');
  assert.equal(await readFile(join(home, '.k-skills/templates/notes.txt'), 'utf8'), 'user template');
  await assert.rejects(stat(join(home, '.ks-kit/state/essay.txt')), { code: 'ENOENT' });
  await assert.rejects(stat(join(home, '.ks-kit/templates/notes.txt')), { code: 'ENOENT' });
});

test('adoption leaves a canonical personal adopt temporary file in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const adopt = join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp');
  await writeFile(adopt, '{"note":"personal"}\n');
  await readReceipt(context);
  assert.equal(await readFile(adopt, 'utf8'), '{"note":"personal"}\n');
});

test('adoption recovery leaves a foreign UUID hashed journal temporary file in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'before-rename');
  await relocateToLegacyHome(home);
  const hashed = join(home, '.k-skills-journal.12345678-1234-1234-1234-123456789abc.' +
    digest(join(home, '.k-skills-journal.json')).slice(0, 20) + '.tmp');
  await writeFile(hashed, 'personal\n');
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await readFile(hashed, 'utf8'), 'personal\n');
});

test('adoption resumes after a crash that left a complete pending adopt temporary file', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(from).endsWith('/.ks-kit-adopt.pending.ks-kit-adopt.tmp')) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  assert.equal((await stat(join(home, '.ks-kit-adopt.pending.ks-kit-adopt.tmp'))).isFile(), true);
  const adopted = await readReceipt(context);
  assert.equal(adopted.entries[0].source, 'ks-kit-bundled');
  await assert.rejects(stat(join(home, '.ks-kit-adopt.pending.ks-kit-adopt.tmp')), { code: 'ENOENT' });
});

test('adoption resumes after a crash that left an empty pending adopt temporary file', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const temp = join(home, '.ks-kit-adopt.pending.ks-kit-adopt.tmp');
  await writeFile(temp, '');
  const adopted = await readReceipt(context);
  assert.equal(adopted.entries[0].source, 'ks-kit-bundled');
  await assert.rejects(stat(temp), { code: 'ENOENT' });
});

test('adoption resumes after a crash that left an empty snapshot adopt temporary file', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  await mkdir(join(home, '.ks-kit/state'), { recursive: true, mode: 0o700 });
  await rename(join(home, '.k-skills/state/receipt.json'), join(home, '.ks-kit/state/receipt.json'));
  await rename(join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json'),
    join(home, '.ks-kit/state/snapshot.' + receipt.txId + '.json'));
  await writeFile(join(home, '.ks-kit-adopt.pending'), encode({ schema: 1, txId: receipt.txId, adopted: true }),
    { mode: 0o600 });
  const temp = join(home, '.ks-kit/state/snapshot.' + receipt.txId + '.json.ks-kit-adopt.tmp');
  await writeFile(temp, '');
  const adopted = await readReceipt(context);
  assert.equal(adopted.entries[0].source, 'ks-kit-bundled');
  await assert.rejects(stat(temp), { code: 'ENOENT' });
});

test('adoption resumes after a crash that moved the receipt before the snapshot', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  await mkdir(join(home, '.ks-kit/state'), { recursive: true, mode: 0o700 });
  await rename(join(home, '.k-skills/state/receipt.json'), join(home, '.ks-kit/state/receipt.json'));
  await writeFile(join(home, '.ks-kit-adopt.pending'), encode({ schema: 1, txId: receipt.txId }), { mode: 0o600 });
  const adopted = await readReceipt(context);
  assert.equal(adopted.entries[0].source, 'ks-kit-bundled');
  assert.equal((await stat(join(home, '.ks-kit/state/snapshot.' + receipt.txId + '.json'))).isFile(), true);
  await assert.rejects(stat(join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json')), { code: 'ENOENT' });
});

test('journal rewrite leaves a personal adopt temporary file in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'prepare');
  await relocateToLegacyHome(home);
  const adopt = join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp');
  await writeFile(adopt, '{"note":"personal"}\n');
  await assert.rejects(readRecovery(context), /Unrecognized temporary file/);
  assert.equal(await readFile(adopt, 'utf8'), '{"note":"personal"}\n');
  assert.equal((await readdir(home)).some((name) => name.endsWith('-journal.json')), true);
});

test('verify leaves current-prefix hashed temporary files with a foreign UUID in place', async (t) => {
  const { home } = await fixture(t);
  const uuid = '12345678-1234-1234-1234-123456789abc';
  const personal = join(home, '.ks-kit-journal.' + uuid + '.' +
    digest(join(home, '.k-skills-journal.json')).slice(0, 20) + '.tmp');
  const target = join(home, '.ks-kit-journal.' + uuid + '.' +
    digest(join(home, '.ks-kit-journal.json')).slice(0, 20) + '.tmp');
  await writeFile(personal, 'personal\n');
  await writeFile(target, 'second personal file\n');
  const verify = spawnSync(process.execPath, [new URL('../../installer/cli.mjs', import.meta.url).pathname, 'verify'],
    { env: { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(await readFile(personal, 'utf8'), 'personal\n');
  assert.equal(await readFile(target, 'utf8'), 'second personal file\n');
});

test('a matching HOME adoption marker does not rewrite a damaged native snapshot hash', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const receiptPath = statePaths(home).receipt;
  const before = parseStrictJson(await readFile(receiptPath), { canonical: true });
  const snapshotPath = statePaths(home).snapshot(before.txId);
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  snapshot.createdServiceDirs = [...snapshot.createdServiceDirs, '/tmp/not-a-real-dir'];
  await writeFile(snapshotPath, encode(snapshot), { mode: 0o600 });
  const pending = join(home, '.ks-kit-adopt.pending');
  await writeFile(pending, encode({ schema: 1, txId: before.txId }), { mode: 0o600 });
  await assert.rejects(rollbackAvailable(context, before), /Missing or damaged snapshot/);
  assert.equal(parseStrictJson(await readFile(receiptPath), { canonical: true }).snapshotHash, before.snapshotHash);
  assert.equal(await readFile(pending, 'utf8'), encode({ schema: 1, txId: before.txId }).toString());
});

test('wizard verify adopts a later 0.1.0 install under an exclusive HOME lock', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  const child = spawnSync('python3', ['-c', `
import os, pexpect, subprocess, sys
from pathlib import Path
home = Path(os.environ['HOME'])
cli = sys.argv[1]
root = sys.argv[2]
probe = home / 'observe-lock.cjs'
probe.write_text('''
const fs = require("node:fs/promises");
const { spawnSync } = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const rename = fs.rename;
fs.rename = function (from, to) {
  if (String(from).endsWith("/.k-skills/state/receipt.json")) {
    const flock = (flag) => spawnSync("flock", ["-n", flag, "-E", "42", process.env.HOME, "true"]).status;
    console.error("lock-probe", flock("-s"), flock("-x"));
  }
  return rename(from, to);
};
syncBuiltinESMExports();
''')
child = pexpect.spawn('node', ['--require', str(probe), cli], env=os.environ, encoding='utf-8', timeout=12)
child.expect('Действие:')
install = subprocess.run(['node', '--input-type=module', '-e', f'''
import {{ chmod, mkdir, readdir, readFile, rename, rm, writeFile }} from "node:fs/promises";
import {{ join }} from "node:path";
import {{ buildPlan, discoverClients }} from "{root}/installer/plan.mjs";
import {{ loadRelease, prepareSelection }} from "{root}/installer/release.mjs";
import {{ withLocks }} from "{root}/installer/state.mjs";
import {{ applyPlan }} from "{root}/installer/transaction.mjs";
const home = process.env.HOME;
const clients = await discoverClients(process.env, []);
const release = await loadRelease();
const context = {{ home, clients, release, env: process.env }};
await withLocks(home, [], "exclusive", async () => {{
  const prepared = await prepareSelection(release, ["babysit-pr"]);
  await applyPlan(context, await buildPlan({{ ...context, action: "install", receipt: null, prepared,
    selection: [{{ client: "codex", scope: "user", id: "babysit-pr" }}] }}), prepared, () => {{}});
}});
const rewrite = (value) => JSON.parse(JSON.stringify(value)
  .replaceAll("ks-kit-bundled", "k-skills-bundled")
  .replaceAll("/.ks-kit", "/.k-skills")
  .replaceAll(".ks-kit/", ".k-skills/")
  .replaceAll(".ks-kit-journal", ".k-skills-journal"));
const {{ encode, parseStrictJson, digest }} = await import("{root}/installer/state.mjs");
await mkdir(join(home, ".k-skills"), {{ mode: 0o700 }});
await rename(join(home, ".ks-kit/state"), join(home, ".k-skills/state"));
const hashes = new Map();
for (const name of await readdir(join(home, ".k-skills/state"))) {{
  if (!name.startsWith("snapshot.") || !name.endsWith(".json")) continue;
  const path = join(home, ".k-skills/state", name);
  const snapshot = rewrite(parseStrictJson(await readFile(path), {{ canonical: true }}));
  await writeFile(path, encode(snapshot), {{ mode: 0o600 }});
  hashes.set(snapshot.txId, digest(encode(snapshot)));
}}
for (const name of await readdir(join(home, ".k-skills/state"))) {{
  if (!name.startsWith("snapshot.") || !name.endsWith(".json")) continue;
  const path = join(home, ".k-skills/state", name);
  const snapshot = parseStrictJson(await readFile(path), {{ canonical: true }});
  if (!snapshot.before || !hashes.has(snapshot.before.txId)) continue;
  snapshot.before.snapshotHash = hashes.get(snapshot.before.txId);
  await writeFile(path, encode(snapshot), {{ mode: 0o600 }});
  hashes.set(snapshot.txId, digest(encode(snapshot)));
}}
const receiptPath = join(home, ".k-skills/state/receipt.json");
const receipt = rewrite(parseStrictJson(await readFile(receiptPath), {{ canonical: true }}));
receipt.snapshotHash = hashes.get(receipt.txId);
await writeFile(receiptPath, encode(receipt), {{ mode: 0o600 }});
await chmod(receiptPath, 0o600);
await rm(join(home, ".ks-kit"), {{ recursive: true, force: true }});
'''], env=os.environ, capture_output=True, text=True)
assert install.returncode == 0, install.stderr
child.sendline('3')
child.expect(pexpect.EOF)
print(child.before)
print('legacy', (home / '.k-skills/state/receipt.json').exists())
print('native', (home / '.ks-kit/state/receipt.json').exists())
`, new URL('../../installer/cli.mjs', import.meta.url).pathname,
    new URL('../..', import.meta.url).pathname], {
    env: { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /lock-probe 42 42/);
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('mixed native and completed legacy receipts are rejected', async (t) => {
  const native = await fixture(t);
  await applyPlan(native.context, await native.plan('install', null), native.prepared, () => {});
  const legacy = await fixture(t);
  await applyPlan(legacy.context, await legacy.plan('install', null), legacy.prepared, () => {});
  await relocateToLegacyHome(legacy.home);
  await mkdir(join(native.home, '.k-skills'), { mode: 0o700 });
  await rename(join(legacy.home, '.k-skills/state'), join(native.home, '.k-skills/state'));
  await assert.rejects(readReceipt(native.context), /одновременно/);
  assert.equal((await stat(join(native.home, '.ks-kit/state/receipt.json'))).isFile(), true);
  assert.equal((await stat(join(native.home, '.k-skills/state/receipt.json'))).isFile(), true);
});

test('legacy prepare recovery keeps a pre-existing HOME/.k-skills/state directory', async (t) => {
  const { context, home } = await fixture(t);
  const state = join(home, '.k-skills/state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(join(home, '.k-skills'), 0o700);
  const before = await stat(state);
  crash(context, 'prepare');
  await relocateToLegacyHome(home);
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(join(home, '.k-skills'), 0o700);
  await markLegacyHomePreexisting(home, [state, join(home, '.ks-kit/state')]);
  const kept = await stat(state);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal((await stat(state)).ino, kept.ino);
  await assert.rejects(stat(join(home, '.ks-kit')), { code: 'ENOENT' });
});

for (const point of ['apply', 'receipt']) {
  test(`legacy ${point} recovery keeps a pre-existing HOME/.k-skills/state directory`, async (t) => {
    const { context, home } = await fixture(t);
    const state = join(home, '.k-skills/state');
    await mkdir(state, { recursive: true, mode: 0o700 });
    await chmod(join(home, '.k-skills'), 0o700);
    crash(context, point);
    await relocateToLegacyHome(home);
    await mkdir(state, { recursive: true, mode: 0o700 });
    await chmod(join(home, '.k-skills'), 0o700);
    await markLegacyHomePreexisting(home, [state, join(home, '.ks-kit/state')]);
    const kept = await stat(state);
    const recovery = await readRecovery(context);
    assert.ok(recovery);
    await recover(context, recovery);
    assert.equal((await stat(state)).ino, kept.ino);
  });
}

test('legacy 0.1.0 adoption leaves a full-shaped journal adopt temporary file from another transaction', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const donor = await fixture(t);
  crash(donor.context, 'prepare');
  await relocateToLegacyHome(donor.home);
  const body = await readFile(join(donor.home, '.k-skills-journal.json'));
  const temp = join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp');
  await writeFile(temp, body);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries.length, 1);
  assert.deepEqual(await readFile(temp), body);
});

test('legacy reinstall recovery finishes adoption before a later snapshot hash change', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  await recover(context, await readRecovery(context));
  await assert.rejects(stat(join(home, '.ks-kit-adopt.pending')), { code: 'ENOENT' });
  const receipt = await readReceipt(context);
  const snapshotPath = statePaths(home).snapshot(receipt.txId);
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  const { txId, ...rest } = snapshot;
  await writeFile(snapshotPath, encode({ txId, ...rest }));
  const receiptBefore = await readFile(statePaths(home).receipt);
  await readReceipt(context);
  assert.deepEqual(await readFile(statePaths(home).receipt), receiptBefore);
  await assert.rejects(rollbackAvailable(context, await readReceipt(context)), /Missing or damaged snapshot/);
});

test('interrupted 0.1.0 reinstall recovery resumes after a leftover journal adopt temp', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(from).endsWith('/.ks-kit-journal.json.ks-kit-adopt.tmp')) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  assert.equal((await stat(join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp'))).isFile(), true);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await readReceipt(context)).entries[0].source, 'ks-kit-bundled');
  await assert.rejects(stat(join(home, '.ks-kit-adopt.pending')), { code: 'ENOENT' });
});

test('interrupted 0.1.0 reinstall recovery resumes after a leftover snapshot adopt temp', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  const journalTx = parseStrictJson(await readFile(join(home, '.k-skills-journal.json')), { canonical: true }).txId;
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(from).endsWith('.ks-kit-adopt.tmp') &&
        String(to).endsWith('/snapshot.' + process.env.JOURNAL_TX + '.json')) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { adoptLegacyHome } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    await adoptLegacyHome(process.env.HOME);
  `], { env: { ...context.env, JOURNAL_TX: journalTx }, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  assert.equal((await stat(join(home, '.ks-kit/state/snapshot.' + journalTx + '.json.ks-kit-adopt.tmp'))).isFile(), true);
  const recovery = await readRecovery(context);
  assert.ok(recovery);
  await recover(context, recovery);
  assert.equal(await hasJournal(home), false);
  assert.equal((await readReceipt(context)).entries[0].source, 'ks-kit-bundled');
  await assert.rejects(stat(join(home, '.ks-kit-adopt.pending')), { code: 'ENOENT' });
});

test('legacy reinstall recovery crash before pending cleanup still detects a later snapshot hash change', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'applied-file', 'reinstall');
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const unlink = fs.unlink;
    fs.unlink = async (path) => {
      if (String(path) === join(process.env.HOME, '.ks-kit-adopt.pending')) process.kill(process.pid, 'SIGKILL');
      return unlink(path);
    };
    syncBuiltinESMExports();
    const { discoverClients } = await import(${JSON.stringify(new URL('../../installer/plan.mjs', import.meta.url).href)});
    const { loadRelease } = await import(${JSON.stringify(new URL('../../installer/release.mjs', import.meta.url).href)});
    const { withLocks } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    const { readRecovery, recover } = await import(${JSON.stringify(new URL('../../installer/transaction.mjs', import.meta.url).href)});
    const home = process.env.HOME;
    const clients = await discoverClients(process.env, []);
    const release = await loadRelease();
    const context = { home, clients, release, env: process.env };
    await withLocks(home, [], 'exclusive', async () => recover(context, await readRecovery(context)));
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  assert.equal((await stat(join(home, '.ks-kit-adopt.pending'))).isFile(), true);
  const receipt = await readReceipt(context);
  await assert.rejects(stat(join(home, '.ks-kit-adopt.pending')), { code: 'ENOENT' });
  const snapshotPath = statePaths(home).snapshot(receipt.txId);
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  const { txId, ...rest } = snapshot;
  await writeFile(snapshotPath, encode({ txId, ...rest }));
  const receiptBefore = await readFile(statePaths(home).receipt);
  await readReceipt(context);
  assert.deepEqual(await readFile(statePaths(home).receipt), receiptBefore);
  await assert.rejects(rollbackAvailable(context, await readReceipt(context)), /Missing or damaged snapshot/);
});

test('committed legacy reinstall recovery crash before pending cleanup still detects a later snapshot hash change', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  crash(context, 'receipt', 'reinstall');
  await relocateToLegacyHome(home);
  const stop = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const unlink = fs.unlink;
    fs.unlink = async (path) => {
      if (String(path) === join(process.env.HOME, '.ks-kit-adopt.pending')) process.kill(process.pid, 'SIGKILL');
      return unlink(path);
    };
    syncBuiltinESMExports();
    const { discoverClients } = await import(${JSON.stringify(new URL('../../installer/plan.mjs', import.meta.url).href)});
    const { loadRelease } = await import(${JSON.stringify(new URL('../../installer/release.mjs', import.meta.url).href)});
    const { withLocks } = await import(${JSON.stringify(new URL('../../installer/state.mjs', import.meta.url).href)});
    const { readRecovery, recover } = await import(${JSON.stringify(new URL('../../installer/transaction.mjs', import.meta.url).href)});
    const home = process.env.HOME;
    const clients = await discoverClients(process.env, []);
    const release = await loadRelease();
    const context = { home, clients, release, env: process.env };
    await withLocks(home, [], 'exclusive', async () => recover(context, await readRecovery(context)));
  `], { env: context.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(stop.signal, 'SIGKILL', stop.stderr);
  const receipt = await readReceipt(context);
  await assert.rejects(stat(join(home, '.ks-kit-adopt.pending')), { code: 'ENOENT' });
  const snapshotPath = statePaths(home).snapshot(receipt.txId);
  const snapshot = parseStrictJson(await readFile(snapshotPath), { canonical: true });
  const { txId, ...rest } = snapshot;
  await writeFile(snapshotPath, encode({ txId, ...rest }));
  const receiptBefore = await readFile(statePaths(home).receipt);
  await readReceipt(context);
  assert.deepEqual(await readFile(statePaths(home).receipt), receiptBefore);
  await assert.rejects(rollbackAvailable(context, await readReceipt(context)), /Missing or damaged snapshot/);
});

test('a missing 0.1.0 snapshot is not treated as a missing completed install', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  await unlink(join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json'));
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  await assert.rejects(stat(join(home, '.ks-kit/state/receipt.json')), { code: 'ENOENT' });
});

test('adoption leaves an unowned UUID snapshot file in HOME/.k-skills/state', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const personal = join(home, '.k-skills/state/snapshot.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json');
  await writeFile(personal, '{"note":"personal snapshot"}\n');
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal snapshot"}\n');
  await assert.rejects(stat(join(home, '.ks-kit/state/snapshot.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json')),
    { code: 'ENOENT' });
});

test('verify leaves a lone unowned UUID snapshot file in HOME/.k-skills/state', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  const personal = join(home, '.k-skills/state/snapshot.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json');
  await writeFile(personal, '{"note":"personal snapshot"}\n');
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal snapshot"}\n');
  await assert.rejects(stat(join(home, '.ks-kit')), { code: 'ENOENT' });
});

test('verify leaves a personal receipt file in HOME/.k-skills/state', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  const personal = join(home, '.k-skills/state/receipt.json');
  await writeFile(personal, '{"note":"personal receipt"}\n');
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal receipt"}\n');
  await assert.rejects(stat(join(home, '.ks-kit')), { code: 'ENOENT' });
});

test('native verify leaves a personal receipt file in HOME/.k-skills/state', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  const personal = join(home, '.k-skills/state/receipt.json');
  await writeFile(personal, '{"note":"personal receipt"}\n');
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries.length, 1);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal receipt"}\n');
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('legacy 0.1.0 adoption leaves an unowned noncanonical snapshot file in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const personal = join(home, '.k-skills/state/snapshot.notes.json');
  await writeFile(personal, '{not json');
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries.length, 1);
  assert.equal(await readFile(personal, 'utf8'), '{not json');
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('verify leaves a personal legacy journal file in place', async (t) => {
  const { context, home } = await fixture(t);
  const personal = join(home, '.k-skills-journal.json');
  await writeFile(personal, '{"note":"personal journal"}\n');
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal journal"}\n');
  await assert.rejects(stat(join(home, '.ks-kit-journal.json')), { code: 'ENOENT' });
});

test('legacy 0.1.0 adoption leaves a personal journal file in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const personal = join(home, '.k-skills-journal.json');
  await writeFile(personal, '{"note":"personal journal"}\n');
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries.length, 1);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal journal"}\n');
  await assert.rejects(stat(join(home, '.ks-kit-journal.json')), { code: 'ENOENT' });
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('verify leaves an incomplete installer-shaped snapshot file in place', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  const personal = join(home, '.k-skills/state/snapshot.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json');
  await writeFile(personal, '{"after":[],"blobs":{},"createdServiceDirs":[],"operations":[],"schema":1,"txId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}\n');
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'),
    '{"after":[],"blobs":{},"createdServiceDirs":[],"operations":[],"schema":1,"txId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}\n');
  await assert.rejects(stat(join(home, '.ks-kit')), { code: 'ENOENT' });
});

test('verify leaves a full-key snapshot file without affected directories in place', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  const personal = join(home, '.k-skills/state/snapshot.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json');
  const body = '{"affectedDirs":[],"after":[],"before":null,"blobs":{},"createdServiceDirs":[],"createdTargetDirs":[],"operations":[],"removedTargetDirs":[],"schema":1,"txId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}\n';
  await writeFile(personal, body);
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), body);
  await assert.rejects(stat(join(home, '.ks-kit')), { code: 'ENOENT' });
});

test('verify leaves a personal current journal file in place', async (t) => {
  const { context, home } = await fixture(t);
  const personal = join(home, '.ks-kit-journal.json');
  await writeFile(personal, '{"note":"personal current journal"}\n');
  await readReceipt(context);
  assert.equal(await hasJournal(home), false);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal current journal"}\n');
});

test('verify leaves a shaped receipt without a matching snapshot in place', async (t) => {
  const { context, home } = await fixture(t);
  await mkdir(join(home, '.k-skills/state'), { recursive: true, mode: 0o700 });
  const personal = join(home, '.k-skills/state/receipt.json');
  const body = '{"entries":[],"schema":1,"snapshotHash":"' + 'a'.repeat(64) +
    '","txId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}\n';
  await writeFile(personal, body);
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), body);
  await assert.rejects(stat(join(home, '.ks-kit')), { code: 'ENOENT' });
});

test('adoption leaves a personal snapshot adopt temporary file in HOME/.k-skills/state', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receipt = parseStrictJson(await readFile(join(home, '.k-skills/state/receipt.json')), { canonical: true });
  const personal = join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json.ks-kit-adopt.tmp');
  await writeFile(personal, '{"note":"personal"}\n');
  await readReceipt(context);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal"}\n');
  await assert.rejects(stat(join(home, '.ks-kit/state/snapshot.' + receipt.txId + '.json.ks-kit-adopt.tmp')),
    { code: 'ENOENT' });
});

test('adoption leaves a foreign UUID hashed temporary file in HOME/.k-skills/state', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const hashed = join(home, '.k-skills/state/.k-skills-journal.12345678-1234-1234-1234-123456789abc.' +
    digest(join(home, '.k-skills/state/receipt.json')).slice(0, 20) + '.tmp');
  await writeFile(hashed, 'personal\n');
  await readReceipt(context);
  assert.equal(await readFile(hashed, 'utf8'), 'personal\n');
  await assert.rejects(stat(join(home, '.ks-kit/state', hashed.slice(hashed.lastIndexOf('/') + 1))), { code: 'ENOENT' });
});

test('legacy prepare adoption leaves a personal current journal in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'prepare');
  await relocateToLegacyHome(home);
  const personal = join(home, '.ks-kit-journal.json');
  await writeFile(personal, '{"note":"personal current journal"}\n');
  await assert.rejects(readRecovery(context), /журнал|одновременно|journal/i);
  assert.equal(await readFile(personal, 'utf8'), '{"note":"personal current journal"}\n');
  assert.equal((await stat(join(home, '.k-skills-journal.json'))).isFile(), true);
});

test('verify leaves a pretty-printed personal current journal in place', async (t) => {
  const { context, home } = await fixture(t);
  const personal = join(home, '.ks-kit-journal.json');
  const body = '{\n  "note": "pretty personal journal"\n}\n';
  await writeFile(personal, body);
  await readReceipt(context);
  assert.equal(await hasJournal(home), false);
  assert.equal(await readFile(personal, 'utf8'), body);
});

test('legacy 0.1.0 adoption leaves a pretty-printed personal journal in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const personal = join(home, '.k-skills-journal.json');
  const body = '{\n  "note": "pretty personal journal"\n}\n';
  await writeFile(personal, body);
  const receipt = await readReceipt(context);
  assert.equal(receipt.entries.length, 1);
  assert.equal(await readFile(personal, 'utf8'), body);
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
});

test('legacy prepare recovery leaves a shaped personal adopt temporary file in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'prepare');
  await relocateToLegacyHome(home);
  const adopt = join(home, '.ks-kit-journal.json.ks-kit-adopt.tmp');
  const body = '{"phase":"prepare","schema":1,"txId":"personal-notes"}\n';
  await writeFile(adopt, body);
  await assert.rejects(readRecovery(context), /Unrecognized temporary file/);
  assert.equal(await readFile(adopt, 'utf8'), body);
  assert.equal((await stat(join(home, '.k-skills-journal.json'))).isFile(), true);
});

test('native recovery leaves a foreign HOME adoption marker in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'applied-file');
  const pending = join(home, '.ks-kit-adopt.pending');
  const body = encode({ schema: 1, txId: '12345678-1234-1234-1234-123456789abc' });
  await writeFile(pending, body, { mode: 0o600 });
  await recover(context, await readRecovery(context));
  assert.equal(await readFile(pending, 'utf8'), body.toString());
  assert.equal(await hasJournal(home), false);
});

test('a completed native install rejects a later same-HOME legacy prepare journal', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const donor = await fixture(t);
  crash(donor.context, 'prepare');
  await relocateToLegacyHome(donor.home);
  const journal = (await readFile(join(donor.home, '.k-skills-journal.json'), 'utf8'))
    .replaceAll(donor.home, home);
  await writeFile(join(home, '.k-skills-journal.json'), journal, { mode: 0o600 });
  await assert.rejects(readReceipt(context), /одновременно/);
  assert.equal((await stat(join(home, '.ks-kit/state/receipt.json'))).isFile(), true);
  assert.equal(await readFile(join(home, '.k-skills-journal.json'), 'utf8'), journal);
});

test('legacy adoption leaves a replaced damaged snapshot and its receipt in place', async (t) => {
  const { context, home, prepared, plan } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  await relocateToLegacyHome(home);
  const receiptPath = join(home, '.k-skills/state/receipt.json');
  const receipt = parseStrictJson(await readFile(receiptPath), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state/snapshot.' + receipt.txId + '.json');
  const damaged = '{"note":"damaged snapshot replaced by unrelated JSON"}\n';
  await writeFile(snapshotPath, damaged);
  const receiptBefore = await readFile(receiptPath, 'utf8');
  await assert.rejects(readReceipt(context), /Missing or damaged snapshot/);
  assert.equal(await readFile(receiptPath, 'utf8'), receiptBefore);
  assert.equal(await readFile(snapshotPath, 'utf8'), damaged);
  await assert.rejects(stat(join(home, '.ks-kit/state/receipt.json')), { code: 'ENOENT' });
});

test('legacy recovery leaves a damaged active snapshot and its journal in place', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'apply');
  await relocateToLegacyHome(home);
  const journalPath = join(home, '.k-skills-journal.json');
  const journal = parseStrictJson(await readFile(journalPath), { canonical: true });
  const snapshotPath = join(home, '.k-skills/state/snapshot.' + journal.txId + '.json');
  const damaged = '{"note":"unrecognizable snapshot content"}\n';
  await writeFile(snapshotPath, damaged);
  const journalBefore = await readFile(journalPath, 'utf8');
  await assert.rejects(readRecovery(context), /Missing or damaged snapshot/);
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore);
  assert.equal(await readFile(snapshotPath, 'utf8'), damaged);
  await assert.rejects(stat(join(home, '.ks-kit-journal.json')), { code: 'ENOENT' });
});

test('wizard custom install does not adopt a later 0.1.0 receipt while HOME is locked', async (t) => {
  const { home } = await fixture(t);
  const child = spawnSync('python3', ['-c', `
import os, pexpect, subprocess, sys
from pathlib import Path
home = Path(os.environ['HOME'])
cli = sys.argv[1]
root = sys.argv[2]
child = pexpect.spawn('node', [cli], env=os.environ, encoding='utf-8', timeout=12)
child.expect('Действие:')
install = subprocess.run(['node', '--input-type=module', '-e', f'''
import {{ chmod, mkdir, readdir, readFile, rename, rm, writeFile }} from "node:fs/promises";
import {{ join }} from "node:path";
import {{ buildPlan, discoverClients }} from "{root}/installer/plan.mjs";
import {{ loadRelease, prepareSelection }} from "{root}/installer/release.mjs";
import {{ withLocks }} from "{root}/installer/state.mjs";
import {{ applyPlan }} from "{root}/installer/transaction.mjs";
const home = process.env.HOME;
const clients = await discoverClients(process.env, []);
const release = await loadRelease();
const context = {{ home, clients, release, env: process.env }};
await withLocks(home, [], "exclusive", async () => {{
  const prepared = await prepareSelection(release, ["babysit-pr"]);
  await applyPlan(context, await buildPlan({{ ...context, action: "install", receipt: null, prepared,
    selection: [{{ client: "codex", scope: "user", id: "babysit-pr" }}] }}), prepared, () => {{}});
}});
const rewrite = (value) => JSON.parse(JSON.stringify(value)
  .replaceAll("ks-kit-bundled", "k-skills-bundled")
  .replaceAll("/.ks-kit", "/.k-skills")
  .replaceAll(".ks-kit/", ".k-skills/")
  .replaceAll(".ks-kit-journal", ".k-skills-journal"));
const {{ encode, parseStrictJson, digest }} = await import("{root}/installer/state.mjs");
await mkdir(join(home, ".k-skills"), {{ mode: 0o700 }});
await rename(join(home, ".ks-kit/state"), join(home, ".k-skills/state"));
const hashes = new Map();
for (const name of await readdir(join(home, ".k-skills/state"))) {{
  if (!name.startsWith("snapshot.") || !name.endsWith(".json")) continue;
  const path = join(home, ".k-skills/state", name);
  const snapshot = rewrite(parseStrictJson(await readFile(path), {{ canonical: true }}));
  await writeFile(path, encode(snapshot), {{ mode: 0o600 }});
  hashes.set(snapshot.txId, digest(encode(snapshot)));
}}
for (const name of await readdir(join(home, ".k-skills/state"))) {{
  if (!name.startsWith("snapshot.") || !name.endsWith(".json")) continue;
  const path = join(home, ".k-skills/state", name);
  const snapshot = parseStrictJson(await readFile(path), {{ canonical: true }});
  if (!snapshot.before || !hashes.has(snapshot.before.txId)) continue;
  snapshot.before.snapshotHash = hashes.get(snapshot.before.txId);
  await writeFile(path, encode(snapshot), {{ mode: 0o600 }});
  hashes.set(snapshot.txId, digest(encode(snapshot)));
}}
const receiptPath = join(home, ".k-skills/state/receipt.json");
const receipt = rewrite(parseStrictJson(await readFile(receiptPath), {{ canonical: true }}));
receipt.snapshotHash = hashes.get(receipt.txId);
await writeFile(receiptPath, encode(receipt), {{ mode: 0o600 }});
await chmod(receiptPath, 0o600);
await rm(join(home, ".ks-kit"), {{ recursive: true, force: true }});
'''], env=os.environ, capture_output=True, text=True)
assert install.returncode == 0, install.stderr
lock = subprocess.Popen(['flock', '-x', str(home), 'cat'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
lock.stdin.write(b'locked\\n')
lock.stdin.flush()
lock.stdout.readline()
child.sendline('2')
child.expect(pexpect.EOF)
print(child.before)
print('legacy', (home / '.k-skills/state/receipt.json').exists())
print('native', (home / '.ks-kit/state/receipt.json').exists())
lock.stdin.close()
lock.wait(timeout=2)
`, new URL('../../installer/cli.mjs', import.meta.url).pathname,
    new URL('../..', import.meta.url).pathname], {
    env: { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout + child.stderr, /holds the lock/);
  assert.equal((await stat(join(home, '.k-skills/state/receipt.json'))).isFile(), true);
  await assert.rejects(stat(join(home, '.ks-kit/state/receipt.json')), { code: 'ENOENT' });
});

test('wizard recovery does not adopt a later 0.1.0 journal while HOME is locked', async (t) => {
  const { context, home } = await fixture(t);
  crash(context, 'prepare');
  const child = spawnSync('python3', ['-c', `
import os, pexpect, subprocess, sys
from pathlib import Path
home = Path(os.environ['HOME'])
cli = sys.argv[1]
root = sys.argv[2]
child = pexpect.spawn('node', [cli], env=os.environ, encoding='utf-8', timeout=12)
child.expect('Действие:')
recover = subprocess.run(['node', '--input-type=module', '-e', f'''
import {{ discoverClients }} from "{root}/installer/plan.mjs";
import {{ loadRelease }} from "{root}/installer/release.mjs";
import {{ withLocks }} from "{root}/installer/state.mjs";
import {{ readRecovery, recover }} from "{root}/installer/transaction.mjs";
const home = process.env.HOME;
const clients = await discoverClients(process.env, []);
const release = await loadRelease();
const context = {{ home, clients, release, env: process.env }};
await withLocks(home, [], "exclusive", async () => recover(context, await readRecovery(context)));
'''], env=os.environ, capture_output=True, text=True)
assert recover.returncode == 0, recover.stderr
crash = subprocess.run(['node', '--input-type=module', '-e', f'''
import {{ buildPlan, discoverClients }} from "{root}/installer/plan.mjs";
import {{ loadRelease, prepareSelection }} from "{root}/installer/release.mjs";
import {{ withLocks }} from "{root}/installer/state.mjs";
import {{ applyPlan }} from "{root}/installer/transaction.mjs";
const home = process.env.HOME;
const clients = await discoverClients(process.env, []);
const release = await loadRelease();
const context = {{ home, clients, release, env: process.env, hook(label) {{
  if (label === "prepare") process.kill(process.pid, "SIGKILL");
}} }};
await withLocks(home, [], "exclusive", async () => {{
  const prepared = await prepareSelection(release, ["babysit-pr"]);
  await applyPlan(context, await buildPlan({{ ...context, action: "install", receipt: null, prepared,
    selection: [{{ client: "codex", scope: "user", id: "babysit-pr" }}] }}), prepared, () => {{}});
}});
'''], env=os.environ, capture_output=True, text=True)
assert crash.returncode != 0
from pathlib import Path
import os
home = Path(os.environ['HOME'])
# rewrite current crash into a 0.1.0 journal layout
rewrite = subprocess.run(['node', '--input-type=module', '-e', f'''
import {{ chmod, mkdir, readdir, readFile, rename, rm, writeFile }} from "node:fs/promises";
import {{ join }} from "node:path";
import {{ digest, encode, parseStrictJson }} from "{root}/installer/state.mjs";
const home = process.env.HOME;
const rewrite = (value) => JSON.parse(JSON.stringify(value)
  .replaceAll("ks-kit-bundled", "k-skills-bundled")
  .replaceAll("/.ks-kit", "/.k-skills")
  .replaceAll(".ks-kit/", ".k-skills/")
  .replaceAll(".ks-kit-journal", ".k-skills-journal"));
await mkdir(join(home, ".k-skills"), {{ mode: 0o700 }});
try {{ await rename(join(home, ".ks-kit/state"), join(home, ".k-skills/state")); }} catch {{}}
try {{
  for (const name of await readdir(join(home, ".k-skills/state"))) {{
    if (!name.startsWith("snapshot.") || !name.endsWith(".json")) continue;
    const path = join(home, ".k-skills/state", name);
    const snapshot = rewrite(parseStrictJson(await readFile(path), {{ canonical: true }}));
    await writeFile(path, encode(snapshot), {{ mode: 0o600 }});
  }}
}} catch {{}}
const journalPath = join(home, ".ks-kit-journal.json");
const journal = rewrite(parseStrictJson(await readFile(journalPath), {{ canonical: true }}));
await writeFile(join(home, ".k-skills-journal.json"), encode(journal), {{ mode: 0o600 }});
await rm(journalPath);
await rm(join(home, ".ks-kit"), {{ recursive: true, force: true }});
'''], env=os.environ, capture_output=True, text=True)
assert rewrite.returncode == 0, rewrite.stderr
lock = subprocess.Popen(['flock', '-x', str(home), 'cat'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
lock.stdin.write(b'locked\\n')
lock.stdin.flush()
lock.stdout.readline()
child.sendline('1')
child.expect(pexpect.EOF)
print(child.before)
print('legacy', (home / '.k-skills-journal.json').exists())
print('native', (home / '.ks-kit-journal.json').exists())
lock.stdin.close()
lock.wait(timeout=2)
`, new URL('../../installer/cli.mjs', import.meta.url).pathname,
    new URL('../..', import.meta.url).pathname], {
    env: { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout + child.stderr, /holds the lock/);
  assert.equal((await stat(join(home, '.k-skills-journal.json'))).isFile(), true);
  await assert.rejects(stat(join(home, '.ks-kit-journal.json')), { code: 'ENOENT' });
});

test('EXDEV at replacement preserves the previous committed snapshot', async (t) => {
  const { context, prepared, plan, home } = await fixture(t);
  await applyPlan(context, await plan('install', null), prepared, () => {});
  const receipt = await readReceipt(context);
  const paths = statePaths(home);
  const oldReceipt = await readFile(paths.receipt);
  const oldSnapshot = await readFile(paths.snapshot(receipt.txId));
  const reinstall = await plan('reinstall', receipt);
  const failure = Object.assign(new Error('injected EXDEV'), { code: 'EXDEV' });
  const hook = (label, path) => {
    if (label === 'before-rename' && path.endsWith('/scripts/pr-wait')) throw failure;
  };
  await assert.rejects(applyPlan({ ...context, hook }, reinstall, prepared, () => {}), failure);
  assert.deepEqual(await readFile(paths.receipt), oldReceipt);
  assert.deepEqual(await readFile(paths.snapshot(receipt.txId)), oldSnapshot);
  assert.equal(await hasJournal(home), false);
});
