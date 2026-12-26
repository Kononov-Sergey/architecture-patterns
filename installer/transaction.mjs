import { randomUUID } from 'node:crypto';
import { chmodSync, constants, lstatSync, mkdirSync } from 'node:fs';
import { link, lstat, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checkLocal, currentFile, pairKey, sameFile, validateEntries, validateFileState } from './plan.mjs';
import { fields, fileLimit, hashPattern } from './release.mjs';
import { absolutePath, adoptLegacyHome, adoptionCreatedKitHome, digest, encode, finishAdoption, inspectPathChain,
  journalIsActive, legacyServicePath, ownedAdoptionPending, parseStrictJson, preexistingCurrentHome, readOrdinary, requireThat, statePaths,
  syncDir, syncExistingParent, within } from './state.mjs';

const limits = { receipt: 16 << 20, journal: 64 << 20, snapshot: 128 << 20 };
const txPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (value) => value === null ? null : digest(encode(value));
const transactionTemp = (path, id) => join(dirname(path), '.ks-kit-journal.' + id + '.' +
  digest(path).slice(0, 20) + '.tmp');
const depthOrder = (a, b) => a.length - b.length || a.localeCompare(b);
const order = (paths) => [...new Set(paths)].sort(depthOrder);

function validId(id) {
  requireThat(typeof id === 'string' && txPattern.test(id) && id.length === 36, 'Invalid transaction ID');
}

function validHash(value) {
  requireThat(typeof value === 'string' && value.length === 64 && hashPattern.test(value), 'Invalid state hash');
}

async function writeTemp(path, data, mode, beforeWrite = () => {}) {
  const descriptor = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
    constants.O_NOFOLLOW, 0o600);
  try {
    await beforeWrite();
    await descriptor.writeFile(data);
    await descriptor.chmod(mode);
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

async function replace(path, data, mode, id, hook = () => {}, recheck = () => {}) {
  const temp = transactionTemp(path, id);
  await writeTemp(temp, data, mode, () => hook('temporary-opened', path));
  await hook('before-rename', path);
  await recheck();
  await rename(temp, path);
  await hook('after-rename', path);
  await syncDir(dirname(path));
}

async function publish(home, journal, path, hook = () => {}) {
  const temp = join(home, '.ks-kit-journal.' + journal.txId + '.tmp');
  await writeTemp(temp, encode(journal), 0o600);
  await hook('before-publication', path);
  await link(temp, path);
  await hook('after-publication', path);
  await syncDir(home);
  await unlink(temp);
  await syncDir(home);
}

async function readRecord(path, home, limit) {
  const file = await readOrdinary(path, home, limit, 0o600);
  return file ? parseStrictJson(file.bytes, { maxBytes: limit, canonical: true }) : null;
}

async function checkReceipt(receipt, context) {
  if (receipt === null) return;
  fields(receipt, ['schema', 'txId', 'entries', 'snapshotHash']);
  requireThat(receipt.schema === 1, 'Unknown receipt schema');
  validId(receipt.txId);
  validHash(receipt.snapshotHash);
  await validateEntries(receipt.entries, context.clients, context.release);
}

function adoptionRoots(context) {
  return (context.clients ?? []).map(({ root }) => root).filter((root) => root && root !== context.home);
}

export async function readReceipt(context) {
  const { home } = context;
  await adoptLegacyHome(home, adoptionRoots(context));
  await checkServiceDirectories(context);
  const receipt = await readRecord(statePaths(home).receipt, home, limits.receipt);
  await checkReceipt(receipt, context);
  return receipt;
}

async function checkServiceDirectories({ home, mountinfo }) {
  await checkLocal(statePaths(home).state, mountinfo);
  for (const dir of [join(home, '.ks-kit'), statePaths(home).state]) {
    const stat = await inspectPathChain(dir, home, { directory: true });
    const forbidden = dir === statePaths(home).state ? 0o077 : 0o022;
    requireThat(!stat || (stat.uid === process.getuid() && (stat.mode & forbidden) === 0),
      'Service directory is not private: ' + dir);
  }
}

async function journalInput(home, roots = []) {
  await adoptLegacyHome(home, roots);
  const { journal } = statePaths(home);
  let stat;
  try {
    stat = await lstat(journal);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.nlink === 1) return { value: await readRecord(journal, home, limits.journal), twin: null };
  requireThat(stat.isFile() && stat.nlink === 2 && stat.uid === process.getuid() &&
    (stat.mode & 0o7777) === 0o600 && stat.size <= limits.journal, 'Unsafe active journal');
  const fd = await open(journal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await fd.stat();
    requireThat(current.ino === stat.ino && current.dev === stat.dev && current.size === stat.size,
      'Active journal changed');
    const value = parseStrictJson(await fd.readFile(), { maxBytes: limits.journal, canonical: true });
    validId(value.txId);
    const twin = join(home, '.ks-kit-journal.' + value.txId + '.tmp');
    const other = await lstat(twin);
    requireThat(other.isFile() && other.nlink === 2 && other.dev === stat.dev && other.ino === stat.ino,
      'Unrecognized journal publication');
    return { value, twin };
  } finally {
    await fd.close();
  }
}

export async function hasJournal(home, roots = []) {
  await adoptLegacyHome(home, roots);
  return journalIsActive(home);
}

function ownedFiles(entries) {
  return new Map(entries.flatMap((entry) => entry.files.map((file) => [
    join(entry.root, file.relativePath), { file, key: pairKey(entry) },
  ])));
}

function allowDirectories(paths, allowed, home) {
  requireThat(Array.isArray(paths) && paths.length <= 18000 && new Set(paths).size === paths.length &&
    paths.every((dir) => absolutePath(dir) && within(home, dir) && allowed.has(dir)), 'Invalid operation directories');
}

function fileEqualsState(state, file) {
  return state === null || (file !== undefined && sameFile(state, file));
}

async function checkOperations(data, before, after, context) {
  requireThat(Array.isArray(data.operations) && data.operations.length <= 12000, 'Invalid operation list');
  const old = ownedFiles(before?.entries ?? []);
  const next = ownedFiles(after);
  const seen = new Set();
  const targets = new Set();
  for (const operation of data.operations) {
    fields(operation, ['path', 'key', 'sourcePath', 'before', 'after']);
    const { path, key } = operation;
    requireThat(absolutePath(path) && within(context.home, path) && !seen.has(path) &&
      (old.has(path) || next.has(path)) && (old.get(path)?.key ?? key) === key &&
      (next.get(path)?.key ?? key) === key && (operation.before !== null || operation.after !== null),
    'Operation outside managed files');
    seen.add(path);
    for (const state of [operation.before, operation.after]) {
      if (state === null) continue;
      fields(state, ['bytes', 'sha256', 'mode']);
      validateFileState(state);
    }
    requireThat(fileEqualsState(operation.before, old.get(path)?.file) &&
      fileEqualsState(operation.after, next.get(path)?.file) &&
      operation.sourcePath === (next.get(path)?.file.path ?? old.get(path)?.file.path),
    'Operation does not match receipt');
    for (let dir = dirname(path); dir !== context.home; dir = dirname(dir)) targets.add(dir);
  }
  const paths = statePaths(context.home);
  const service = new Set([dirname(paths.state), paths.state]);
  allowDirectories(data.createdTargetDirs, targets, context.home);
  allowDirectories(data.removedTargetDirs, targets, context.home);
  allowDirectories(data.createdServiceDirs, service, context.home);
  requireThat(data.createdTargetDirs.every((dir) => !service.has(dir)) &&
    data.removedTargetDirs.every((dir) => !service.has(dir)), 'Target directory overlaps state');
  const affected = affectedDirectories(context.home, data);
  requireThat(JSON.stringify(data.affectedDirs) === JSON.stringify(affected), 'Invalid affected directories');
}

function affectedDirectories(home, data) {
  return order([home, statePaths(home).state, ...data.operations.map(({ path }) => dirname(path)),
    ...[...data.createdServiceDirs, ...data.createdTargetDirs, ...data.removedTargetDirs]
      .flatMap((dir) => [dir, dirname(dir)])]);
}

async function checkJournal(value, context) {
  fields(value, ['schema', 'txId', 'phase', 'before', 'after', 'snapshotHash', 'previousSnapshot', 'operations',
    'createdServiceDirs', 'createdTargetDirs', 'removedTargetDirs', 'affectedDirs']);
  validId(value.txId);
  validHash(value.snapshotHash);
  requireThat(value.schema === 1 && ['prepare', 'apply'].includes(value.phase), 'Unknown journal format');
  await checkReceipt(value.before, context);
  await checkReceipt(value.after, context);
  requireThat(value.after?.txId === value.txId && value.after.snapshotHash === value.snapshotHash &&
    value.previousSnapshot === (value.before?.txId ?? null), 'Journal receipt mismatch');
  await checkOperations(value, value.before, value.after.entries, context);
}

async function checkSnapshot(value, context) {
  fields(value, ['schema', 'txId', 'before', 'after', 'operations', 'createdServiceDirs',
    'createdTargetDirs', 'removedTargetDirs', 'affectedDirs', 'blobs']);
  validId(value.txId);
  requireThat(value.schema === 1 && value.blobs && typeof value.blobs === 'object' &&
    !Array.isArray(value.blobs), 'Unknown snapshot format');
  await checkReceipt(value.before, context);
  await validateEntries(value.after, context.clients, context.release);
  await checkOperations(value, value.before, value.after, context);
  const sizes = new Map();
  let total = 0;
  for (const { before } of value.operations) {
    if (!before) continue;
    total += before.bytes;
    requireThat(!sizes.has(before.sha256) || sizes.get(before.sha256) === before.bytes, 'Inconsistent snapshot blob');
    sizes.set(before.sha256, before.bytes);
  }
  requireThat(total <= (48 << 20) && Object.keys(value.blobs).length === sizes.size, 'Invalid snapshot blob set');
  for (const [sha256, size] of sizes) {
    const base64 = value.blobs[sha256];
    requireThat(typeof base64 === 'string' && base64.length === Math.ceil(size / 3) * 4, 'Invalid snapshot blob');
    const data = Buffer.from(base64, 'base64');
    requireThat(data.length === size && data.toString('base64') === base64 && digest(data) === sha256,
      'Damaged snapshot blob');
  }
}

async function loadSnapshot(context, txId, expectedHash) {
  const snapshot = await readRecord(statePaths(context.home).snapshot(txId), context.home, limits.snapshot);
  requireThat(snapshot?.txId === txId && hash(snapshot) === expectedHash, 'Missing or damaged snapshot');
  await checkSnapshot(snapshot, context);
  return snapshot;
}

async function removeOwnFile(path, home, allowedMode = (mode) => mode === 0o600) {
  const info = await inspectPathChain(path, home);
  if (!info) return;
  requireThat(info.uid === process.getuid() && allowedMode(info.mode & 0o7777), 'Unrecognized temporary file: ' + path);
  await unlink(path);
  await syncDir(dirname(path));
}

async function removeOwnDir(path, home) {
  const info = await inspectPathChain(path, home, { directory: true });
  if (!info) return;
  requireThat(info.uid === process.getuid() && [0o700, 0o2700].includes(info.mode & 0o7777),
    'Unrecognized created directory: ' + path);
  await rmdir(path);
  await syncDir(dirname(path));
}

async function adoptionPending(home) {
  return await ownedAdoptionPending(home);
}

async function removeLegacyInterruptedHome(home, journal) {
  if (!(await adoptionPending(home))) return;
  const legacy = join(home, '.k-skills');
  if (await adoptionCreatedKitHome(home) && await inspectPathChain(legacy, home, { directory: true }) &&
    (await readdir(legacy)).length === 0) {
    await removeOwnDir(legacy, home);
  }
  if (!(journal.createdServiceDirs ?? []).includes(join(home, '.ks-kit'))) return;
  if (await inspectPathChain(join(home, '.ks-kit'), home, { directory: true })) return;
  if (!(await inspectPathChain(legacy, home, { directory: true }))) return;
  if ((await readdir(legacy)).length) return;
  await removeOwnDir(legacy, home);
}

async function removeAdoptionServiceParent(home, journal) {
  if (!(await adoptionPending(home)) || await preexistingCurrentHome(home)) return;
  const current = join(home, '.ks-kit');
  const created = journal.createdServiceDirs ?? [];
  if (created.includes(current) || !created.includes(join(current, 'state'))) return;
  if (!(await inspectPathChain(join(home, '.k-skills'), home, { directory: true }))) return;
  if (await inspectPathChain(statePaths(home).receipt, home)) return;
  if (!(await inspectPathChain(current, home, { directory: true }))) return;
  if ((await readdir(current)).length) return;
  await removeOwnDir(current, home);
}

async function createDir(path, { home }) {
  const existing = await inspectPathChain(path, home, { directory: true });
  if (existing) {
    requireThat(existing.uid === process.getuid() && [0o700, 0o2700].includes(existing.mode & 0o7777),
      'Unrecognized created directory: ' + path);
  } else {
    // Keep umask changes synchronous so no other file creation can interleave.
    const mask = process.umask(0o077);
    try {
      mkdirSync(path, { mode: 0o700 });
    } finally {
      process.umask(mask);
    }
  }
  // Linux may inherit setgid from the parent even when mkdir requests 0700.
  if ((lstatSync(path).mode & 0o7777) !== 0o700) chmodSync(path, 0o700);
  requireThat((lstatSync(path).mode & 0o7777) === 0o700, 'Invalid created directory mode: ' + path);
  await syncDir(path);
  await syncDir(dirname(path));
}

async function clearTemps(context, journal) {
  const { home } = context;
  const paths = statePaths(home);
  for (const path of [paths.receipt, paths.snapshot(journal.txId), paths.journal, ...journal.operations.map((op) => op.path)]) {
    // A crash before fchmod can leave a stricter initial mode due to umask.
    await removeOwnFile(transactionTemp(path, journal.txId), home, (mode) => (mode & ~0o700) === 0);
  }
}

async function syncAffected(home, journal) {
  for (const dir of journal.affectedDirs) await syncExistingParent(dir, home);
}

async function closeJournal(home, journal) {
  await syncAffected(home, journal);
  const path = statePaths(home).journal;
  await unlink(path);
  try {
    await syncDir(home);
  } catch (error) {
    try {
      await publish(home, journal, path);
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], 'Failed to sync HOME and republish the journal');
    }
    throw error;
  }
}

async function applyFile(op, data, expected, target, context, txId) {
  const recheck = async () => {
    const options = await checkLocal(op.path, context.mountinfo);
    requireThat(target?.mode !== '0700' || !options.includes('noexec'), 'Executable destination is mounted noexec');
    requireThat(sameFile(await currentFile(op.path, context.home), expected), 'File changed: ' + op.path);
  };
  await recheck();
  if (target === null) {
    await unlink(op.path);
    await syncDir(dirname(op.path));
    return;
  }
  requireThat(data && data.length === target.bytes && digest(data) === target.sha256, 'Missing verified bytes: ' + op.path);
  await replace(op.path, data, parseInt(target.mode, 8), txId, context.hook, recheck);
}

async function checkOperationMounts(context, data, restoring = false) {
  for (const path of new Set([...data.affectedDirs, ...data.operations.map((op) => op.path)])) {
    await checkLocal(path, context.mountinfo);
  }
  for (const op of data.operations) {
    if ((restoring ? op.before : op.after)?.mode !== '0700') continue;
    requireThat(!(await checkLocal(op.path, context.mountinfo)).includes('noexec'),
      'Executable destination is mounted noexec: ' + op.path);
  }
}

async function classify(context, journal) {
  const receipt = await readReceipt(context);
  const receiptHash = hash(receipt);
  requireThat(receiptHash === hash(journal.before) ||
    (journal.phase === 'apply' && receiptHash === hash(journal.after)), 'Unrecognized receipt after interruption');
  return receiptHash === hash(journal.after);
}

export async function readRecovery(context) {
  const input = await journalInput(context.home, adoptionRoots(context));
  if (!input) return null;
  await checkJournal(input.value, context);
  const committed = await classify(context, input.value);
  return { ...input, committed };
}

export async function recover(context, recovery) {
  const { home, hook = () => {} } = context;
  const paths = statePaths(home);
  let { value: journal, twin, committed } = recovery;
  await checkOperationMounts(context, journal, !committed);
  if (twin) {
    await unlink(twin);
    await syncDir(home);
  }
  if (journal.phase === 'apply') {
    const snapshot = await loadSnapshot(context, journal.txId, journal.snapshotHash);
    requireThat(JSON.stringify(snapshot.operations) === JSON.stringify(journal.operations) &&
      JSON.stringify(snapshot.after) === JSON.stringify(journal.after.entries) &&
      hash(snapshot.before) === hash(journal.before) &&
      ['createdServiceDirs', 'createdTargetDirs', 'removedTargetDirs', 'affectedDirs'].every((key) =>
        JSON.stringify(snapshot[key]) === JSON.stringify(journal[key])), 'Journal and snapshot disagree');
    for (const op of journal.operations) {
      const current = await currentFile(op.path, home);
      requireThat(sameFile(current, op.after) || (!committed && sameFile(current, op.before)),
        'File changed during interrupted operation: ' + op.path);
    }
    await clearTemps(context, journal);
    if (committed) {
      await syncDir(paths.state);
      if (journal.previousSnapshot) await removeOwnFile(paths.snapshot(journal.previousSnapshot), home);
    } else {
      for (const dir of order(journal.removedTargetDirs)) await createDir(dir, context);
      for (const op of [...journal.operations].reverse()) {
        const current = await currentFile(op.path, home);
        if (!sameFile(current, op.before)) {
          const body = op.before && Buffer.from(snapshot.blobs[op.before.sha256], 'base64');
          await applyFile(op, body, op.after, op.before, context, journal.txId);
          await hook('recovered-file', op.path);
        }
      }
      for (const dir of order(journal.createdTargetDirs).reverse()) {
        await removeOwnDir(dir, home);
        await hook('recovered-dir', dir);
      }
      await syncAffected(home, journal);
      journal = { ...journal, phase: 'prepare' };
      await replace(paths.journal, encode(journal), 0o600, journal.txId, hook);
      await hook('recovered-prepare');
    }
  }
  if (journal.phase === 'prepare') {
    // A previous recovery may have renamed the marker and died before syncing HOME.
    // Make that phase durable before removing the snapshot needed by its predecessor.
    await syncDir(home);
    await clearTemps(context, journal);
    await removeOwnFile(paths.snapshot(journal.txId), home);
    await removeLegacyInterruptedHome(home, journal);
    for (const dir of order(journal.createdServiceDirs).reverse()) {
      await removeOwnDir(dir, home);
      const legacy = legacyServicePath(home, dir);
      if (legacy !== dir && await adoptionPending(home)) await removeOwnDir(legacy, home);
    }
    await removeAdoptionServiceParent(home, journal);
  }
  await closeJournal(home, journal);
  await finishAdoption(home, journal.txId);
}

async function buildSnapshot(context, plan, txId) {
  const { home } = context;
  const paths = statePaths(home);
  const blobs = {};
  const createdServiceDirs = [];
  for (const dir of [dirname(paths.state), paths.state]) {
    if (!(await inspectPathChain(dir, home, { directory: true }))) createdServiceDirs.push(dir);
  }
  const createdTargetDirs = new Set();
  for (const op of plan.operations) {
    requireThat(sameFile(await currentFile(op.path, home), op.before), 'Plan changed: ' + op.path);
    if (op.before) {
      const input = await readOrdinary(op.path, home, fileLimit);
      requireThat(input && digest(input.bytes) === op.before.sha256 &&
        input.mode === parseInt(op.before.mode, 8), 'File changed: ' + op.path);
      blobs[op.before.sha256] = input.bytes.toString('base64');
    }
    if (op.after) {
      for (let dir = dirname(op.path); dir !== home; dir = dirname(dir)) {
        if (await inspectPathChain(dir, home, { directory: true })) break;
        if (!createdServiceDirs.includes(dir)) createdTargetDirs.add(dir);
      }
    }
  }
  const snapshot = { schema: 1, txId, before: plan.before, after: plan.after, operations: plan.operations,
    createdServiceDirs, createdTargetDirs: order(createdTargetDirs), removedTargetDirs: plan.removedTargetDirs ?? [],
    affectedDirs: null, blobs };
  snapshot.affectedDirs = affectedDirectories(home, snapshot);
  await checkSnapshot(snapshot, context);
  return snapshot;
}

export async function applyPlan(context, plan, prepared, verify) {
  const { home, hook = () => {} } = context;
  const paths = statePaths(home);
  requireThat(!await hasJournal(home, adoptionRoots(context)), 'Recover the active journal first');
  requireThat(hash(await readReceipt(context)) === hash(plan.before), 'Receipt changed');
  const txId = randomUUID();
  const snapshot = await buildSnapshot(context, plan, txId);
  await checkOperationMounts(context, snapshot);
  const snapshotData = encode(snapshot);
  const snapshotHash = digest(snapshotData);
  const after = { schema: 1, txId, entries: plan.after, snapshotHash };
  let journal = { schema: 1, txId, phase: 'prepare', before: plan.before, after, snapshotHash,
    previousSnapshot: plan.before?.txId ?? null, operations: plan.operations, createdServiceDirs: snapshot.createdServiceDirs,
    createdTargetDirs: snapshot.createdTargetDirs, removedTargetDirs: snapshot.removedTargetDirs, affectedDirs: snapshot.affectedDirs };
  await checkJournal(journal, context);
  requireThat(snapshotData.length <= limits.snapshot && encode(journal).length <= limits.journal &&
    encode(after).length <= limits.receipt, 'Private state exceeds its size limit');
  for (const path of [paths.receipt, paths.snapshot(txId), paths.journal, ...plan.operations.map((op) => op.path)]) {
    requireThat(!await inspectPathChain(transactionTemp(path, txId), home), 'Reserved temporary file already exists');
  }
  for (const op of plan.operations) {
    if (!op.after) continue;
    const bytes = prepared.get(op.path) ?? prepared.get(op.key.split('/')[1] + '/' + op.sourcePath);
    requireThat(bytes?.length === op.after.bytes && digest(bytes) === op.after.sha256, 'Missing prepared file: ' + op.path);
  }
  try {
    await publish(home, journal, paths.journal, hook);
    await hook('prepare');
    for (const dir of snapshot.createdServiceDirs) {
      await createDir(dir, context);
      await hook('service-dir', dir);
    }
    await replace(paths.snapshot(txId), snapshotData, 0o600, txId, hook);
    journal = { ...journal, phase: 'apply' };
    await replace(paths.journal, encode(journal), 0o600, txId, hook);
    await hook('apply');
    for (const dir of snapshot.createdTargetDirs) {
      await createDir(dir, context);
      await hook('target-dir', dir);
    }
    for (const op of plan.operations) {
      const bytes = prepared.get(op.path) ?? prepared.get(op.key.split('/')[1] + '/' + op.sourcePath);
      await applyFile(op, bytes, op.before, op.after, context, txId);
      await hook('applied-file', op.path);
    }
    for (const dir of order(snapshot.removedTargetDirs).reverse()) await removeOwnDir(dir, home);
    await syncAffected(home, journal);
    for (const op of plan.operations) {
      requireThat(sameFile(await currentFile(op.path, home), op.after), 'Application verification failed: ' + op.path);
    }
    await verify();
    await hook('before-receipt');
    await replace(paths.receipt, encode(after), 0o600, txId, hook);
    await hook('receipt');
    await recover(context, { value: journal, twin: null, committed: true });
  } catch (error) {
    const active = await readRecovery(context);
    if (active?.value.txId === txId && !active.committed) await recover(context, active);
    throw error;
  }
}

export async function planRollback(context, receipt) {
  requireThat(receipt, 'No completed transaction to roll back');
  const snapshot = await loadSnapshot(context, receipt.txId, receipt.snapshotHash);
  await checkOperationMounts(context, snapshot, true);
  requireThat(JSON.stringify(receipt.entries) === JSON.stringify(snapshot.after), 'Receipt and snapshot disagree');
  const prepared = new Map();
  const operations = [];
  for (const op of [...snapshot.operations].reverse()) {
    requireThat(sameFile(await currentFile(op.path, context.home), op.after), 'Local change prevents rollback: ' + op.path);
    if (op.before) prepared.set(op.path, Buffer.from(snapshot.blobs[op.before.sha256], 'base64'));
    operations.push({ ...op, before: op.after, after: op.before });
  }
  return { action: 'rollback', before: receipt, after: snapshot.before?.entries ?? [], operations,
    removedTargetDirs: snapshot.createdTargetDirs, prepared, needed: [], downgrades: [] };
}

export async function rollbackAvailable(context, receipt) {
  if (!receipt) return false;
  await planRollback(context, receipt);
  return true;
}
