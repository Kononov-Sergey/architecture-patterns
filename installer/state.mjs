import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const encode = (value) => Buffer.from(JSON.stringify(value) + '\n');

export class Conflict extends Error {}

export function requireThat(condition, message) {
  if (!condition) throw new Conflict(message);
}

export function parseStrictJson(raw, { maxBytes = 2 << 20, canonical = false } = {}) {
  const bytes = Buffer.from(raw);
  requireThat(bytes.length <= maxBytes && !bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191])),
    'JSON exceeds its size limit or contains a BOM');
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    JSON.parse(source);
  } catch {
    throw new Conflict('Invalid JSON encoding or syntax');
  }
  const tokens = /[ \t\r\n]*(?:"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|true|false|null|-?(?:0|[1-9][0-9]*)|[{}\[\]:,])/gy;
  let token;
  let end = 0;
  function advance() {
    const match = tokens.exec(source);
    if (match) {
      token = match[0].trimStart();
      end = tokens.lastIndex;
    } else {
      requireThat(/^[ \t\r\n]*$/.test(source.slice(end)), 'Invalid JSON token');
      token = undefined;
    }
  }
  function consume(expected) {
    requireThat(token === expected, 'Malformed JSON');
    advance();
  }
  function string() {
    requireThat(token?.startsWith('"'), 'Expected a JSON string');
    const value = JSON.parse(token);
    requireThat(value.isWellFormed(), 'Invalid Unicode string');
    advance();
    return value;
  }
  function value(depth) {
    requireThat(depth < 100 && token !== undefined, 'Invalid JSON nesting');
    if (token === '{') {
      advance();
      const result = {};
      if (token !== '}') {
        while (true) {
          const key = string();
          requireThat(!Object.hasOwn(result, key) && !['__proto__', 'constructor', 'prototype'].includes(key),
            'Duplicate or reserved JSON key');
          consume(':');
          result[key] = value(depth + 1);
          if (token !== ',') break;
          advance();
        }
      }
      consume('}');
      return result;
    }
    if (token === '[') {
      advance();
      const result = [];
      if (token !== ']') {
        while (true) {
          result.push(value(depth + 1));
          if (token !== ',') break;
          advance();
        }
      }
      consume(']');
      return result;
    }
    if (token.startsWith('"')) return string();
    const primitive = JSON.parse(token);
    requireThat(typeof primitive !== 'number' || Number.isSafeInteger(primitive), 'Invalid JSON integer');
    advance();
    return primitive;
  }
  advance();
  const result = value(0);
  requireThat(token === undefined && (!canonical || bytes.equals(encode(result))), 'Noncanonical JSON');
  return result;
}

export function within(root, path) {
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

export function absolutePath(path) {
  return typeof path === 'string' && path.isWellFormed() && path.startsWith('/') &&
    path === resolve(path) && normalize(path) === path && !path.includes('\0');
}

export async function inspectPathChain(path, boundary, { directory = false } = {}) {
  requireThat(absolutePath(path) && within(boundary, path), 'Path outside authorized root: ' + path);
  let current = '/';
  const parts = path.split('/').filter(Boolean);
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (directory || index < parts.length - 1) {
      requireThat(stat.isDirectory(), 'Expected a real directory: ' + current);
    } else {
      requireThat(stat.isFile() && stat.nlink === 1, 'Expected an ordinary single-link file: ' + current);
    }
    if (index === parts.length - 1) return stat;
  }
  return lstat('/');
}

export async function readOrdinary(path, root, limit, mode) {
  const stat = await inspectPathChain(path, root);
  if (!stat) return null;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    requireThat(current.isFile() && current.nlink === 1 && current.ino === stat.ino &&
      current.dev === stat.dev && current.size <= limit &&
      (mode === undefined || ((current.mode & 0o7777) === mode && current.uid === process.getuid())),
    'Unsafe file or file exceeds limit: ' + path);
    const buffer = Buffer.alloc(current.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    requireThat(offset === current.size, 'File size changed: ' + path);
    return { bytes: buffer.subarray(0, offset), mode: current.mode & 0o7777 };
  } finally {
    await file.close();
  }
}

export function statePaths(home) {
  const state = resolve(home, '.ks-kit/state');
  return {
    state, receipt: resolve(state, 'receipt.json'),
    journal: resolve(home, '.ks-kit-journal.json'),
    snapshot: (id) => resolve(state, 'snapshot.' + id + '.json'),
  };
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function receiptRoots(...receipts) {
  return [...new Set(receipts.flatMap((receipt) => (receipt?.entries ?? []).map((entry) => entry.root)))];
}

function under(root, path) {
  return path === root || path.startsWith(root + '/');
}

function translateKitPath(root, path, { homeService = false } = {}) {
  const legacyKit = join(root, '.k-skills');
  const currentKit = join(root, '.ks-kit');
  if (path === legacyKit) return currentKit;
  const prefixes = homeService ? ['state', 'templates'] : ['templates'];
  for (const name of prefixes) {
    const legacy = join(legacyKit, name);
    if (path === legacy || path.startsWith(legacy + '/')) return currentKit + path.slice(legacyKit.length);
  }
  return path;
}

function translateLegacyPath(home, path, roots = []) {
  if (typeof path !== 'string') return path;
  const next = path;
  const ordered = [...new Set([home, ...roots])].sort((a, b) => b.length - a.length);
  for (const root of ordered) {
    if (!under(root, next) && next !== join(root, '.k-skills')) continue;
    if (root !== home) return translateKitPath(root, next);
    return translateKitPath(home, next, { homeService: true });
  }
  return next;
}

function translateLegacyEntry(entry) {
  return {
    ...entry,
    source: entry.source === 'k-skills-bundled' ? 'ks-kit-bundled' : entry.source,
    files: entry.files.map((file) => ({
      ...file,
      relativePath: file.relativePath.startsWith('.k-skills/templates/') || file.relativePath === '.k-skills/templates' ?
        '.ks-kit/' + file.relativePath.slice('.k-skills/'.length) : file.relativePath,
    })),
  };
}

function translateLegacyReceipt(receipt) {
  return receipt && { ...receipt, entries: receipt.entries.map(translateLegacyEntry) };
}

function translateLegacyDirs(home, paths, roots = []) {
  return paths.map((path) => translateLegacyPath(home, path, roots));
}

function recomputeAffectedDirs(home, data) {
  const depthOrder = (a, b) => a.length - b.length || a.localeCompare(b);
  return [...new Set([home, statePaths(home).state, ...data.operations.map(({ path }) => dirname(path)),
    ...[...data.createdServiceDirs, ...data.createdTargetDirs, ...data.removedTargetDirs]
      .flatMap((dir) => [dir, dirname(dir)])])].sort(depthOrder);
}

async function readCanonical(path, maxBytes) {
  return parseStrictJson(await readFile(path), { canonical: true, maxBytes });
}

async function writeCanonical(path, value) {
  const temp = path + '.ks-kit-adopt.tmp';
  if (await pathExists(temp)) {
    requireThat(await adoptTempOwned(temp), 'Unrecognized temporary file: ' + temp);
    await unlink(temp);
  }
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
    constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(encode(value));
    await file.chmod(0o600);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temp, path);
  await syncDir(dirname(path));
}

function legacyEntries(value) {
  if (!value || typeof value !== 'object') return [];
  const entries = [];
  if (Array.isArray(value.entries)) entries.push(...value.entries);
  if (Array.isArray(value.after)) entries.push(...value.after);
  else if (value.after?.entries) entries.push(...value.after.entries);
  if (value.before?.entries) entries.push(...value.before.entries);
  return entries;
}

function hasLegacyMarkers(home, value) {
  const entries = legacyEntries(value);
  if (entries.some((entry) => entry?.source === 'k-skills-bundled')) return true;
  if (entries.some((entry) => (entry.files ?? []).some((file) =>
    file.relativePath === '.k-skills/templates' || file.relativePath?.startsWith('.k-skills/templates/')))) {
    return true;
  }
  const state = join(home, '.k-skills/state');
  const paths = [
    ...(value?.operations ?? []).map((operation) => operation.path),
    ...(value?.createdServiceDirs ?? []),
    ...(value?.createdTargetDirs ?? []),
    ...(value?.removedTargetDirs ?? []),
    ...(value?.affectedDirs ?? []),
  ];
  return paths.some((path) => path === state || path?.startsWith(state + '/'));
}

async function detachJournalTwin(home, journalPath) {
  const stat = await lstat(journalPath);
  if (stat.nlink !== 2) return;
  for (const name of await readdir(home)) {
    if (!name.startsWith('.ks-kit-journal.') || !name.endsWith('.tmp')) continue;
    const twin = join(home, name);
    const other = await lstat(twin);
    if (other.ino === stat.ino && other.dev === stat.dev) {
      await unlink(twin);
      return;
    }
  }
}

function ownedAdoptTemp(path, value) {
  if (!value || typeof value !== 'object') return false;
  const txId = typeof value.txId === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.txId);
  if (path.endsWith('.ks-kit-journal.json.ks-kit-adopt.tmp')) {
    return value.schema === 1 && txId && ['prepare', 'apply'].includes(value.phase) &&
      Array.isArray(value.operations) && typeof value.snapshotHash === 'string' &&
      value.snapshotHash.length === 64 &&
      ['before', 'after', 'previousSnapshot', 'createdServiceDirs', 'createdTargetDirs',
        'removedTargetDirs', 'affectedDirs'].every((key) => Object.hasOwn(value, key));
  }
  if (path.endsWith('/receipt.json.ks-kit-adopt.tmp')) {
    return value.schema === 1 && txId && Array.isArray(value.entries) &&
      typeof value.snapshotHash === 'string' && value.snapshotHash.length === 64;
  }
  if (path.endsWith('/.ks-kit-adopt.pending.ks-kit-adopt.tmp')) {
    return value.schema === 1 && txId;
  }
  return value.schema === 1 && txId && Array.isArray(value.operations) &&
    Array.isArray(value.after) && value.blobs !== null && typeof value.blobs === 'object' &&
    !Array.isArray(value.blobs) && Array.isArray(value.createdServiceDirs) &&
    Array.isArray(value.createdTargetDirs) && Array.isArray(value.removedTargetDirs) &&
    Array.isArray(value.affectedDirs) && value.affectedDirs.length > 0 && Object.hasOwn(value, 'before');
}

function homeFromAdoptPath(path) {
  if (path.endsWith('/.ks-kit-adopt.pending') || path.endsWith('/.ks-kit-adopt.pending.ks-kit-adopt.tmp') ||
    path.endsWith('/.ks-kit-journal.json') || path.endsWith('/.ks-kit-journal.json.ks-kit-adopt.tmp')) {
    return dirname(path);
  }
  const marker = '/.ks-kit/';
  const index = path.lastIndexOf(marker);
  return index === -1 ? null : path.slice(0, index);
}

async function incompleteAdoptTemp(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return false;
    const bytes = await readFile(path);
    if (bytes.length === 0) return true;
    parseStrictJson(bytes, { canonical: false, maxBytes: 128 << 20 });
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error instanceof Conflict) {
      const text = (await readFile(path)).toString('utf8').trimStart();
      return text.startsWith('{') || text.startsWith('[');
    }
    throw error;
  }
}

async function adoptTempOwned(path) {
  try {
    const value = parseStrictJson(await readFile(path), { canonical: true, maxBytes: 128 << 20 });
    if (!ownedAdoptTemp(path, value)) return false;
    const home = homeFromAdoptPath(path);
    return Boolean(home && (await currentAdoptionTxIds(home)).has(value.txId));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
  }
  if (!(await incompleteAdoptTemp(path))) return false;
  if (path.endsWith('/.ks-kit-adopt.pending.ks-kit-adopt.tmp')) return true;
  const home = homeFromAdoptPath(path);
  return Boolean(home && await ownedAdoptionPending(home));
}

async function refuseUnrecognizedJournalAdoptTemp(home) {
  const temp = statePaths(home).journal + '.ks-kit-adopt.tmp';
  if (!(await pathExists(temp))) return;
  requireThat(await adoptTempOwned(temp), 'Unrecognized temporary file: ' + temp);
}

async function removeAdoptTemps(home) {
  const paths = statePaths(home);
  const owned = [paths.journal + '.ks-kit-adopt.tmp', paths.receipt + '.ks-kit-adopt.tmp'];
  if (await pathExists(paths.state)) {
    for (const name of await readdir(paths.state)) {
      if (/^snapshot\.[a-f0-9-]{36}\.json\.ks-kit-adopt\.tmp$/.test(name)) {
        owned.push(join(paths.state, name));
      }
    }
  }
  for (const path of owned) {
    try {
      if (await adoptTempOwned(path)) await unlink(path);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
    }
  }
}

const legacyUuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const legacyHashedTemp = new RegExp(`^\\.k-skills-journal\\.(${legacyUuid})\\.([a-f0-9]{20})\\.tmp$`);
const legacyPublicationTemp = new RegExp(`^\\.k-skills-journal\\.(${legacyUuid})\\.tmp$`);

async function ownedLegacyTemp(home, dir, name) {
  const hashed = legacyHashedTemp.exec(name);
  if (hashed) {
    const paths = statePaths(home);
    const journalPath = await ownedJournalFile(paths.journal) ? paths.journal :
      await ownedJournalFile(join(home, '.k-skills-journal.json')) ? join(home, '.k-skills-journal.json') : null;
    const receiptPath = await pathExists(paths.receipt) ? paths.receipt : join(home, '.k-skills/state/receipt.json');
    const snapshotPath = await pathExists(paths.snapshot(hashed[1])) ? paths.snapshot(hashed[1]) :
      join(home, '.k-skills/state/snapshot.' + hashed[1] + '.json');
    if (!journalPath) {
      return false;
    }
    const journal = await readCanonical(journalPath, 64 << 20);
    const receipt = await ownedCompletedReceipt(dirname(receiptPath)) ? await readCanonical(receiptPath, 16 << 20) : null;
    if (hashed[1] !== journal.txId && hashed[1] !== receipt?.txId && !(await pathExists(snapshotPath))) {
      return false;
    }
    const candidates = [paths.journal, paths.receipt, paths.snapshot(hashed[1]),
      join(home, '.k-skills-journal.json'), join(home, '.k-skills/state/receipt.json'),
      join(home, '.k-skills/state/snapshot.' + hashed[1] + '.json')];
    for (const operation of journal.operations ?? []) {
      candidates.push(operation.path, legacyServicePath(home, operation.path));
    }
    return candidates.some((path) => digest(path).slice(0, 20) === hashed[2] ||
      digest(legacyServicePath(home, path)).slice(0, 20) === hashed[2]);
  }
  const publication = legacyPublicationTemp.exec(name);
  if (!publication) return false;
  const journalPath = await ownedJournalFile(statePaths(home).journal) ? statePaths(home).journal :
    await ownedJournalFile(join(home, '.k-skills-journal.json')) ? join(home, '.k-skills-journal.json') : null;
  if (!journalPath) return false;
  const journal = await lstat(journalPath);
  const twin = await lstat(join(dir, name));
  return journal.ino === twin.ino && journal.dev === twin.dev;
}

async function renameLegacyTemps(home, dir) {
  if (!(await pathExists(dir))) return;
  for (const name of await readdir(dir)) {
    if (!(await ownedLegacyTemp(home, dir, name))) continue;
    const from = join(dir, name);
    const to = join(dir, name.replace('.k-skills-journal.', '.ks-kit-journal.'));
    requireThat(!(await pathExists(to)), 'Найдены одновременно старый и новый временный файл ks-kit');
    await rename(from, to);
  }
}

async function snapshotHashes(home) {
  const paths = statePaths(home);
  const hashes = new Map();
  if (!(await pathExists(paths.state))) return hashes;
  for (const name of await readdir(paths.state)) {
    if (!name.startsWith('snapshot.') || !name.endsWith('.json')) continue;
    hashes.set(name.slice('snapshot.'.length, -'.json'.length),
      digest(await readFile(join(paths.state, name))));
  }
  return hashes;
}

async function refreshReceiptHashes(home) {
  const paths = statePaths(home);
  for (let pass = 0; pass < 100; pass++) {
    let changed = false;
    const hashes = await snapshotHashes(home);
    if (await pathExists(paths.state)) {
      for (const name of await readdir(paths.state)) {
        if (!(await installerSnapshotToRead(home, paths.state, name))) continue;
        const snapshotPath = join(paths.state, name);
        const snapshot = await readCanonical(snapshotPath, 128 << 20);
        const previous = snapshot.before && hashes.get(snapshot.before.txId);
        if (!previous || previous === snapshot.before.snapshotHash) continue;
        snapshot.before.snapshotHash = previous;
        await writeCanonical(snapshotPath, snapshot);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const hashes = await snapshotHashes(home);
  if (await pathExists(paths.receipt)) {
    const receipt = await readCanonical(paths.receipt, 16 << 20);
    if (hashes.has(receipt.txId) && receipt.snapshotHash !== hashes.get(receipt.txId)) {
      receipt.snapshotHash = hashes.get(receipt.txId);
      await writeCanonical(paths.receipt, receipt);
    }
  }
  if (await ownedJournalFile(paths.journal)) {
    const journal = await readCanonical(paths.journal, 64 << 20);
    let changed = false;
    if (journal.before && hashes.has(journal.before.txId) &&
      journal.before.snapshotHash !== hashes.get(journal.before.txId)) {
      journal.before.snapshotHash = hashes.get(journal.before.txId);
      changed = true;
    }
    if (hashes.has(journal.txId) && journal.snapshotHash !== hashes.get(journal.txId)) {
      journal.snapshotHash = hashes.get(journal.txId);
      if (journal.after) journal.after.snapshotHash = journal.snapshotHash;
      changed = true;
    }
    if (changed) await writeCanonical(paths.journal, journal);
  }
}

export function legacyServicePath(home, path) {
  const currentHome = join(home, '.ks-kit');
  const legacyHome = join(home, '.k-skills');
  let next = path;
  if (next === join(home, '.ks-kit-journal.json')) next = join(home, '.k-skills-journal.json');
  else if (next === currentHome || next === join(currentHome, 'state') || next.startsWith(join(currentHome, 'state') + '/') ||
    next === join(currentHome, 'templates') || next.startsWith(join(currentHome, 'templates') + '/')) {
    next = legacyHome + next.slice(currentHome.length);
  }
  return next.replace(/\/\.ks-kit\/templates(?=\/|$)/g, '/.k-skills/templates');
}

async function retargetStateTemps(home) {
  const paths = statePaths(home);
  const candidates = new Set([paths.receipt, paths.journal]);
  const dirs = new Set([home, paths.state]);
  if (await ownedJournalFile(paths.journal)) {
    const journal = await readCanonical(paths.journal, 64 << 20);
    candidates.add(paths.snapshot(journal.txId));
    for (const operation of journal.operations) {
      candidates.add(operation.path);
      dirs.add(dirname(operation.path));
    }
  }
  if (await pathExists(paths.state)) {
    for (const name of await readdir(paths.state)) {
      if (name.startsWith('snapshot.') && name.endsWith('.json')) {
        candidates.add(join(paths.state, name));
      }
      const match = /^\.ks-kit-journal\.([a-f0-9-]{36})\.([a-f0-9]{20})\.tmp$/.exec(name);
      if (match) candidates.add(paths.snapshot(match[1]));
    }
  }
  const txIds = new Set();
  if (await ownedJournalFile(paths.journal)) txIds.add((await readCanonical(paths.journal, 64 << 20)).txId);
  if (await ownedCompletedReceipt(paths.state)) txIds.add((await readCanonical(paths.receipt, 16 << 20)).txId);
  if (!txIds.size) return;
  for (const dir of dirs) {
    if (!(await pathExists(dir))) continue;
    for (const name of await readdir(dir)) {
      const match = /^\.ks-kit-journal\.([a-f0-9-]{36})\.([a-f0-9]{20})\.tmp$/.exec(name);
      if (!match || !txIds.has(match[1])) continue;
      for (const current of candidates) {
        const legacy = legacyServicePath(home, current);
        if (digest(current).slice(0, 20) !== match[2] && digest(legacy).slice(0, 20) !== match[2]) continue;
        const next = join(dir, '.ks-kit-journal.' + match[1] + '.' + digest(current).slice(0, 20) + '.tmp');
        if (join(dir, name) !== next) {
          requireThat(!(await pathExists(next)), 'Найдены одновременно старый и новый временный файл ks-kit');
          await rename(join(dir, name), next);
        }
        break;
      }
    }
  }
}

async function adoptionStateDir(home) {
  const current = statePaths(home).state;
  if (await pathExists(current)) return current;
  const legacy = join(home, '.k-skills/state');
  return await pathExists(legacy) ? legacy : null;
}

async function assertLegacySnapshotHashes(home) {
  const state = await adoptionStateDir(home);
  if (!state) return;
  const recorded = new Map();
  const remember = (txId, snapshotHash, legacy) => {
    if (!txId || !snapshotHash || !legacy) return;
    const previous = recorded.get(txId) ?? new Set();
    previous.add(snapshotHash);
    recorded.set(txId, previous);
  };
  const receiptPath = join(state, 'receipt.json');
  if (await ownedReceiptFile(receiptPath)) {
    const receipt = await readCanonical(receiptPath, 16 << 20);
    const snapshotPath = join(state, 'snapshot.' + receipt.txId + '.json');
    if (await pathExists(snapshotPath)) {
      requireThat(await ownedSnapshotFile(snapshotPath, 'snapshot.' + receipt.txId + '.json'),
        'Missing or damaged snapshot');
      remember(receipt.txId, receipt.snapshotHash, true);
    } else {
      requireThat(!(Array.isArray(receipt.entries) && receipt.entries.length > 0),
        'Missing or damaged snapshot');
    }
  }
  const journalPath = await ownedJournalFile(statePaths(home).journal) ? statePaths(home).journal :
    await ownedJournalFile(join(home, '.k-skills-journal.json')) ? join(home, '.k-skills-journal.json') : null;
  if (journalPath) {
    const journal = await readCanonical(journalPath, 64 << 20);
    const legacy = hasLegacyMarkers(home, journal);
    remember(journal.txId, journal.snapshotHash, legacy);
    if (journal.before) remember(journal.before.txId, journal.before.snapshotHash, legacy);
  }
  for (const txId of await referencedSnapshotIds(home, state)) {
    const snapshotPath = join(state, 'snapshot.' + txId + '.json');
    if (!(await pathExists(snapshotPath))) continue;
    requireThat(await ownedSnapshotFile(snapshotPath, 'snapshot.' + txId + '.json'),
      'Missing or damaged snapshot');
  }
  for (const name of await readdir(state)) {
    if (!(await installerSnapshotToRead(home, state, name))) continue;
    const snapshot = await readCanonical(join(state, name), 128 << 20);
    if (snapshot.before) {
      remember(snapshot.before.txId, snapshot.before.snapshotHash, hasLegacyMarkers(home, snapshot));
    }
  }
  for (const name of await readdir(state)) {
    if (!(await installerSnapshotToRead(home, state, name))) continue;
    const snapshotPath = join(state, name);
    const snapshot = await readCanonical(snapshotPath, 128 << 20);
    if (!hasLegacyMarkers(home, snapshot)) continue;
    const txId = name.slice('snapshot.'.length, -'.json'.length);
    const expected = recorded.get(txId);
    if (!expected?.size) continue;
    requireThat(expected.has(digest(await readFile(snapshotPath))), 'Missing or damaged snapshot');
    if (snapshot.before) {
      const previous = join(state, 'snapshot.' + snapshot.before.txId + '.json');
      if (await pathExists(previous)) {
        requireThat(snapshot.before.snapshotHash === digest(await readFile(previous)),
          'Missing or damaged snapshot');
      }
    }
  }
}

function adoptionPendingPath(home) {
  return join(home, '.ks-kit-adopt.pending');
}

const adoptionTxPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function currentAdoptionTxIds(home) {
  const ids = new Set();
  for (const [path, limit] of [
    [statePaths(home).receipt, 16 << 20],
    [join(home, '.k-skills/state/receipt.json'), 16 << 20],
    [statePaths(home).journal, 64 << 20],
    [join(home, '.k-skills-journal.json'), 64 << 20],
  ]) {
    if (!(await pathExists(path))) continue;
    try {
      const value = await readCanonical(path, limit);
      if (adoptionTxPattern.test(value?.txId)) ids.add(value.txId);
    } catch (error) {
      if (error instanceof Conflict) continue;
      throw error;
    }
  }
  return ids;
}

async function currentAdoptionTxId(home) {
  for (const [path, limit] of [
    [statePaths(home).receipt, 16 << 20],
    [join(home, '.k-skills/state/receipt.json'), 16 << 20],
    [statePaths(home).journal, 64 << 20],
    [join(home, '.k-skills-journal.json'), 64 << 20],
  ]) {
    if (!(await pathExists(path))) continue;
    try {
      const value = await readCanonical(path, limit);
      if (adoptionTxPattern.test(value?.txId)) return value.txId;
    } catch (error) {
      if (error instanceof Conflict) continue;
      throw error;
    }
  }
  return null;
}

async function readAdoptionPending(home) {
  try {
    const file = await readOrdinary(adoptionPendingPath(home), home, 1024, 0o600);
    if (!file) return null;
    const value = parseStrictJson(file.bytes, { maxBytes: 1024, canonical: true });
    const keys = Object.keys(value ?? {});
    const allowed = new Set(['schema', 'txId', 'preexistingCurrent', 'createdKitHome', 'adopted']);
    if (value?.schema === 1 && adoptionTxPattern.test(value?.txId) &&
      keys.every((key) => allowed.has(key)) && keys.includes('schema') && keys.includes('txId') &&
      (value.preexistingCurrent === undefined || typeof value.preexistingCurrent === 'boolean') &&
      (value.createdKitHome === undefined || typeof value.createdKitHome === 'boolean') &&
      (value.adopted === undefined || typeof value.adopted === 'boolean')) {
      return value;
    }
    return null;
  } catch (error) {
    if (error instanceof Conflict) return null;
    throw error;
  }
}

export async function ownedAdoptionPending(home) {
  const pending = await readAdoptionPending(home);
  return Boolean(pending && (await currentAdoptionTxIds(home)).has(pending.txId));
}

async function adoptionPendingExists(home) {
  return await ownedAdoptionPending(home);
}

async function currentSnapshotsStillLegacy(home) {
  const state = statePaths(home).state;
  if (!(await pathExists(state))) return false;
  for (const name of await readdir(state)) {
    if (!(await installerSnapshotToRead(home, state, name))) continue;
    if (hasLegacyMarkers(home, await readCanonical(join(state, name), 128 << 20))) return true;
  }
  return false;
}

async function staleAdoptionHashes(home) {
  const paths = statePaths(home);
  const snapshotHash = async (txId) => {
    const snapshot = paths.snapshot(txId);
    return txId && await pathExists(snapshot) ? digest(await readFile(snapshot)) : null;
  };
  if (await pathExists(paths.receipt) && await pathExists(paths.state)) {
    const receipt = await readCanonical(paths.receipt, 16 << 20);
    const hash = await snapshotHash(receipt.txId);
    if (hash && receipt.snapshotHash !== hash) return true;
  }
  if (await pathExists(paths.state)) {
    for (const name of await readdir(paths.state)) {
      if (!(await installerSnapshotToRead(home, paths.state, name))) continue;
      const snapshot = await readCanonical(join(paths.state, name), 128 << 20);
      const previous = snapshot.before && await snapshotHash(snapshot.before.txId);
      if (previous && snapshot.before.snapshotHash !== previous) return true;
    }
  }
  if (await ownedJournalFile(paths.journal)) {
    const journal = await readCanonical(paths.journal, 64 << 20);
    const hash = await snapshotHash(journal.txId);
    if (hash && journal.snapshotHash !== hash) return true;
    const previous = journal.before && await snapshotHash(journal.before.txId);
    if (previous && journal.before.snapshotHash !== previous) return true;
  }
  return false;
}

async function adoptionRewriteStarted(home) {
  if (await currentSnapshotsStillLegacy(home) || await currentRecordsStillLegacy(home) ||
    await ownedJournalFile(join(home, '.k-skills-journal.json')) ||
    (await ownedJournalFile(statePaths(home).journal) &&
      hasLegacyMarkers(home, await readCanonical(statePaths(home).journal, 64 << 20)))) {
    return true;
  }
  if (await adoptionPendingExists(home) && await ownedLegacyState(home) &&
    await pathExists(statePaths(home).receipt)) {
    return true;
  }
  const pending = await readAdoptionPending(home);
  return (pending?.adopted === true || pending?.createdKitHome === true) && await staleAdoptionHashes(home);
}

async function adoptionResume(home) {
  return await adoptionPendingExists(home) && await adoptionRewriteStarted(home);
}

async function writeAdoptionPending(home) {
  if (await adoptionPendingExists(home) || await pathExists(adoptionPendingPath(home))) return;
  const txId = await currentAdoptionTxId(home);
  if (!txId) return;
  const pending = { schema: 1, txId, adopted: true };
  if (await pathExists(join(home, '.ks-kit'))) pending.preexistingCurrent = true;
  if (await installerCreatedKitHome(home)) pending.createdKitHome = true;
  await writeCanonical(adoptionPendingPath(home), pending);
}

export async function preexistingCurrentHome(home) {
  return (await readAdoptionPending(home))?.preexistingCurrent === true;
}

export async function adoptionCreatedKitHome(home) {
  return (await readAdoptionPending(home))?.createdKitHome === true;
}

async function ownedJournalFile(path) {
  try {
    const value = parseStrictJson(await readFile(path), { canonical: true, maxBytes: 64 << 20 });
    return value?.schema === 1 && adoptionTxPattern.test(value.txId) &&
      ['prepare', 'apply'].includes(value.phase) && Array.isArray(value.operations) &&
      typeof value.snapshotHash === 'string' && value.snapshotHash.length === 64 &&
      ['before', 'after', 'previousSnapshot', 'createdServiceDirs', 'createdTargetDirs',
        'removedTargetDirs', 'affectedDirs'].every((key) => Object.hasOwn(value, key));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
    return false;
  }
}

export async function journalIsActive(home) {
  const path = statePaths(home).journal;
  if (!(await pathExists(path))) return false;
  if (await ownedJournalFile(path)) return true;
  return !(await readableJson(path, 64 << 20));
}

async function readableJson(path, maxBytes) {
  try {
    parseStrictJson(await readFile(path), { canonical: false, maxBytes });
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
    return false;
  }
}

async function readableCanonical(path, maxBytes) {
  try {
    parseStrictJson(await readFile(path), { canonical: true, maxBytes });
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
    return false;
  }
}

async function ownedReceiptFile(path) {
  try {
    const value = parseStrictJson(await readFile(path), { canonical: true, maxBytes: 16 << 20 });
    return value?.schema === 1 && adoptionTxPattern.test(value.txId) &&
      Array.isArray(value.entries) && typeof value.snapshotHash === 'string' && value.snapshotHash.length === 64;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
    return false;
  }
}

async function ownedCompletedReceipt(dir) {
  const receiptPath = join(dir, 'receipt.json');
  if (!(await ownedReceiptFile(receiptPath))) return false;
  const receipt = await readCanonical(receiptPath, 16 << 20);
  const name = 'snapshot.' + receipt.txId + '.json';
  const snapshotPath = join(dir, name);
  if (await ownedSnapshotFile(snapshotPath, name)) return true;
  return Array.isArray(receipt.entries) && receipt.entries.length > 0 && !(await pathExists(snapshotPath));
}

async function damagedReferencedSnapshot(dir) {
  const receiptPath = join(dir, 'receipt.json');
  if (!(await ownedReceiptFile(receiptPath))) return false;
  const receipt = await readCanonical(receiptPath, 16 << 20);
  const name = 'snapshot.' + receipt.txId + '.json';
  const snapshotPath = join(dir, name);
  return await pathExists(snapshotPath) && !(await ownedSnapshotFile(snapshotPath, name));
}

async function ownedSnapshotFile(path, name) {
  try {
    const value = parseStrictJson(await readFile(path), { canonical: true, maxBytes: 128 << 20 });
    const txId = name.slice('snapshot.'.length, name.indexOf('.json'));
    return value?.schema === 1 && value.txId === txId && Array.isArray(value.operations) &&
      Array.isArray(value.after) && value.blobs !== null && typeof value.blobs === 'object' &&
      !Array.isArray(value.blobs) && Array.isArray(value.createdServiceDirs) &&
      Array.isArray(value.createdTargetDirs) && Array.isArray(value.removedTargetDirs) &&
      Array.isArray(value.affectedDirs) && value.affectedDirs.length > 0 && Object.hasOwn(value, 'before');
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
    return false;
  }
}

async function ownedSnapshotName(dir, name) {
  return new RegExp(`^snapshot\\.${legacyUuid}\\.json$`).test(name) &&
    await ownedSnapshotFile(join(dir, name), name);
}

async function referencedSnapshotIds(home, dir) {
  const ids = new Set();
  const receiptPath = join(dir, 'receipt.json');
  if (await ownedCompletedReceipt(dir) || await damagedReferencedSnapshot(dir)) {
    ids.add((await readCanonical(receiptPath, 16 << 20)).txId);
  }
  const journalPath = await ownedJournalFile(statePaths(home).journal) ? statePaths(home).journal :
    await ownedJournalFile(join(home, '.k-skills-journal.json')) ? join(home, '.k-skills-journal.json') : null;
  if (journalPath) {
    const journal = await readCanonical(journalPath, 64 << 20);
    if (adoptionTxPattern.test(journal?.txId)) ids.add(journal.txId);
    if (adoptionTxPattern.test(journal?.before?.txId)) ids.add(journal.before.txId);
  }
  return ids;
}

async function installerSnapshotToRead(home, dir, name) {
  if (await ownedSnapshotName(dir, name)) return true;
  const match = new RegExp(`^snapshot\\.(${legacyUuid})\\.json$`).exec(name);
  return Boolean(match && (await referencedSnapshotIds(home, dir)).has(match[1]));
}

async function ownedLegacyState(home) {
  const state = join(home, '.k-skills/state');
  if (await ownedCompletedReceipt(state)) return true;
  if (!(await pathExists(state))) return false;
  for (const name of await readdir(state)) {
    if (await ownedSnapshotName(state, name)) return true;
  }
  return false;
}

async function ownedLegacyTemps(home) {
  const state = join(home, '.k-skills/state');
  if (!(await pathExists(state))) return false;
  for (const name of await readdir(state)) {
    if (await ownedLegacyTemp(home, state, name)) return true;
  }
  return false;
}

async function ownedStateName(home, dir, name) {
  if (name === 'receipt.json') return ownedCompletedReceipt(dir);
  if (new RegExp(`^snapshot\\.${legacyUuid}\\.json$`).test(name)) {
    return ownedSnapshotFile(join(dir, name), name);
  }
  if (new RegExp(`^snapshot\\.${legacyUuid}\\.json\\.ks-kit-adopt\\.tmp$`).test(name)) {
    try {
      return await adoptTempOwned(join(dir, name));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof Conflict)) throw error;
      return false;
    }
  }
  if (await ownedLegacyTemp(home, dir, name)) return true;
  const legacyName = name.replace('.ks-kit-journal.', '.k-skills-journal.');
  return legacyName !== name && await ownedLegacyTemp(home, dir, legacyName);
}

async function moveOwnedEntries(from, to, owned, keepEmpty = false) {
  if (!(await pathExists(from))) return false;
  await ensureDir(dirname(to));
  await ensureDir(to);
  let moved = false;
  for (const name of await readdir(from)) {
    if (!(await owned(name))) continue;
    requireThat(!(await pathExists(join(to, name))), 'Найдены одновременно ~/.k-skills и ~/.ks-kit');
    await rename(join(from, name), join(to, name));
    moved = true;
  }
  if (!keepEmpty) await removeEmptyDir(from);
  return moved;
}

export async function finishAdoption(home, recoveredTxId = null) {
  const pending = await readAdoptionPending(home);
  if (!pending) return;
  const current = await currentAdoptionTxId(home);
  if (pending.txId !== recoveredTxId && pending.txId !== current) return;
  await unlink(adoptionPendingPath(home));
}

async function rewriteLegacyState(home) {
  const paths = statePaths(home);
  let changed = false;
  const resume = await adoptionResume(home);
  const preexisting = await preexistingCurrentHome(home);
  if (await pathExists(paths.state)) {
    await renameLegacyTemps(home, paths.state);
    if (!resume) await assertLegacySnapshotHashes(home);
    for (const name of await readdir(paths.state)) {
      if (!(await installerSnapshotToRead(home, paths.state, name))) continue;
      const snapshotPath = join(paths.state, name);
      const snapshot = await readCanonical(snapshotPath, 128 << 20);
      if (!hasLegacyMarkers(home, snapshot)) continue;
      const roots = receiptRoots(snapshot.before, { entries: snapshot.after });
      const next = {
        ...snapshot,
        before: translateLegacyReceipt(snapshot.before),
        after: snapshot.after.map(translateLegacyEntry),
        operations: snapshot.operations.map((operation) => ({
          ...operation, path: translateLegacyPath(home, operation.path, roots),
        })),
        createdServiceDirs: translateLegacyDirs(home, snapshot.createdServiceDirs, roots)
          .filter((dir) => !(preexisting && dir === join(home, '.ks-kit'))),
        createdTargetDirs: translateLegacyDirs(home, snapshot.createdTargetDirs, roots),
        removedTargetDirs: translateLegacyDirs(home, snapshot.removedTargetDirs, roots),
        affectedDirs: translateLegacyDirs(home, snapshot.affectedDirs, roots),
      };
      next.affectedDirs = recomputeAffectedDirs(home, next);
      await writeCanonical(snapshotPath, next);
      changed = true;
    }
    if (await pathExists(paths.receipt)) {
      const receipt = await readCanonical(paths.receipt, 16 << 20);
      if (hasLegacyMarkers(home, receipt) || changed) {
        const next = translateLegacyReceipt(receipt);
        const snapshot = await readCanonical(paths.snapshot(next.txId), 128 << 20);
        next.snapshotHash = digest(encode(snapshot));
        await writeCanonical(paths.receipt, next);
        changed = true;
      }
    }
  }
  if (await ownedJournalFile(paths.journal)) {
    const journal = await readCanonical(paths.journal, 64 << 20);
    if (hasLegacyMarkers(home, journal) || changed) {
      await detachJournalTwin(home, paths.journal);
      const roots = receiptRoots(journal.before, journal.after);
      const next = {
        ...journal,
        before: translateLegacyReceipt(journal.before),
        after: translateLegacyReceipt(journal.after),
        operations: journal.operations.map((operation) => ({
          ...operation, path: translateLegacyPath(home, operation.path, roots),
        })),
        createdServiceDirs: translateLegacyDirs(home, journal.createdServiceDirs, roots)
          .filter((dir) => !(preexisting && dir === join(home, '.ks-kit'))),
        createdTargetDirs: translateLegacyDirs(home, journal.createdTargetDirs, roots),
        removedTargetDirs: translateLegacyDirs(home, journal.removedTargetDirs, roots),
        affectedDirs: translateLegacyDirs(home, journal.affectedDirs, roots),
      };
      next.affectedDirs = recomputeAffectedDirs(home, next);
      if (await pathExists(paths.snapshot(next.txId))) {
        next.snapshotHash = digest(encode(await readCanonical(paths.snapshot(next.txId), 128 << 20)));
        if (next.after) next.after.snapshotHash = next.snapshotHash;
      }
      await writeCanonical(paths.journal, next);
      for (const operation of next.operations) await renameLegacyTemps(home, dirname(operation.path));
      changed = true;
    } else {
      for (const operation of journal.operations) await renameLegacyTemps(home, dirname(operation.path));
    }
  }
  if (changed || resume) await refreshReceiptHashes(home);
  await retargetStateTemps(home);
  return changed || resume;
}

async function ensureDir(path) {
  if (await pathExists(path)) return;
  await mkdir(path, { mode: 0o700 });
}

async function interruptedServiceDir(path) {
  if (!(await pathExists(path))) return false;
  const stat = await lstat(path);
  return stat.isDirectory() && (stat.mode & 0o7777) === 0o700 && (await readdir(path)).length === 0;
}

async function adoptionParentReady(parent) {
  if (!(await pathExists(parent))) return true;
  if (await interruptedServiceDir(parent)) return true;
  const stat = await lstat(parent);
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700) return false;
  const names = await readdir(parent);
  return names.every((name) => name === 'state' || name === 'templates');
}

async function moveIfPresent(from, to) {
  if (!(await pathExists(from))) return false;
  const parent = dirname(to);
  requireThat(!(await pathExists(to)) && await adoptionParentReady(parent),
    'Найдены одновременно ~/.k-skills и ~/.ks-kit');
  await ensureDir(parent);
  await rename(from, to);
  return true;
}

async function adoptionRoots(home, selectedRoots = []) {
  const current = statePaths(home);
  const receiptPath = await ownedCompletedReceipt(current.state) ? current.receipt : join(home, '.k-skills/state/receipt.json');
  const journalPath = await ownedJournalFile(current.journal) ? current.journal : join(home, '.k-skills-journal.json');
  const receipts = [];
  if (await ownedCompletedReceipt(dirname(receiptPath))) receipts.push(await readCanonical(receiptPath, 16 << 20));
  if (await ownedJournalFile(journalPath)) {
    const journal = await readCanonical(journalPath, 64 << 20);
    receipts.push(journal.before, journal.after);
  }
  return [...new Set([...receiptRoots(...receipts), ...selectedRoots])];
}

async function installerCreatedServiceDir(home, dir) {
  const owned = new Set([dir, dir.replace(join(home, '.ks-kit'), join(home, '.k-skills')),
    dir.replace(join(home, '.k-skills'), join(home, '.ks-kit'))]);
  const owns = (dirs) => (dirs ?? []).some((item) => owned.has(item));
  for (const journalPath of [statePaths(home).journal, join(home, '.k-skills-journal.json')]) {
    if (await ownedJournalFile(journalPath) && owns((await readCanonical(journalPath, 64 << 20)).createdServiceDirs)) {
      return true;
    }
  }
  for (const state of [statePaths(home).state, join(home, '.k-skills/state')]) {
    if (!(await pathExists(state))) continue;
    for (const name of await readdir(state)) {
      if (!(await installerSnapshotToRead(home, state, name))) continue;
      if (owns((await readCanonical(join(state, name), 128 << 20)).createdServiceDirs)) return true;
    }
  }
  return false;
}

async function installerCreatedKitHome(home) {
  const owned = new Set([join(home, '.ks-kit'), join(home, '.k-skills')]);
  const owns = (dirs) => (dirs ?? []).some((dir) => owned.has(dir));
  const journalPath = await ownedJournalFile(statePaths(home).journal) ? statePaths(home).journal :
    join(home, '.k-skills-journal.json');
  if (await ownedJournalFile(journalPath) && owns((await readCanonical(journalPath, 64 << 20)).createdServiceDirs)) {
    return true;
  }
  const state = await adoptionStateDir(home);
  if (!state) return false;
  for (const name of await readdir(state)) {
    if (!(await installerSnapshotToRead(home, state, name))) continue;
    if (owns((await readCanonical(join(state, name), 128 << 20)).createdServiceDirs)) return true;
  }
  return false;
}

async function hasLegacyInstall(home) {
  if (await ownedJournalFile(join(home, '.k-skills-journal.json'))) return true;
  if (await pathExists(join(home, '.k-skills-journal.json')) &&
    !(await readableJson(join(home, '.k-skills-journal.json'), 64 << 20))) return true;
  const state = join(home, '.k-skills/state');
  if (await ownedCompletedReceipt(state) || await damagedReferencedSnapshot(state)) return true;
  if (await pathExists(state)) {
    for (const name of await readdir(state)) {
      if (await ownedSnapshotName(state, name)) return true;
    }
  }
  return currentRecordsStillLegacy(home);
}

async function currentRecordsStillLegacy(home) {
  const current = statePaths(home);
  if (await pathExists(current.receipt) &&
    hasLegacyMarkers(home, await readCanonical(current.receipt, 16 << 20))) return true;
  if (await ownedJournalFile(current.journal) &&
    hasLegacyMarkers(home, await readCanonical(current.journal, 64 << 20))) return true;
  return false;
}

function workspaceOccupies(home, roots, path) {
  return roots.some((root) => root !== home && (under(path, root) || under(root, path)));
}

async function removeEmptyDir(path) {
  try {
    await rmdir(path);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
  }
}

export async function adoptLegacyHome(home, selectedRoots = []) {
  const currentReceipt = statePaths(home).receipt;
  if (await pathExists(currentReceipt) &&
    !hasLegacyMarkers(home, await readCanonical(currentReceipt, 16 << 20)) &&
    !(await adoptionPendingExists(home))) {
    requireThat(!(await ownedLegacyState(home)), 'Найдены одновременно ~/.k-skills и ~/.ks-kit');
    const leftoverJournal = join(home, '.k-skills-journal.json');
    if (await ownedJournalFile(leftoverJournal)) {
      const journal = await readCanonical(leftoverJournal, 64 << 20);
      const ownedRoots = [home, join(home, '.k-skills'), join(home, '.k-skills/state')];
      const paths = [...(journal.operations ?? []).map((operation) => operation.path),
        ...(journal.createdServiceDirs ?? []), ...(journal.affectedDirs ?? [])];
      requireThat(!paths.some((path) => ownedRoots.some((root) => path === root || path?.startsWith(root + '/'))),
        'Найдены одновременно ~/.k-skills и ~/.ks-kit');
    }
    return false;
  }
  const legacyDir = join(home, '.k-skills');
  const currentDir = join(home, '.ks-kit');
  const legacyJournal = join(home, '.k-skills-journal.json');
  const currentJournal = join(home, '.ks-kit-journal.json');
  if (await pathExists(legacyJournal) && !(await ownedJournalFile(legacyJournal)) &&
    !(await readableJson(legacyJournal, 64 << 20))) {
    await readCanonical(legacyJournal, 64 << 20);
  }
  const hasLegacyJournal = await ownedJournalFile(legacyJournal);
  const hasCurrentJournal = await ownedJournalFile(currentJournal);
  requireThat(!(hasLegacyJournal && hasCurrentJournal), 'Найдены одновременно старый и новый журнал ks-kit');
  const legacyState = join(legacyDir, 'state');
  const legacyTemplates = join(legacyDir, 'templates');
  const currentState = join(currentDir, 'state');
  const currentTemplates = join(currentDir, 'templates');
  const roots = await adoptionRoots(home, selectedRoots);
  const legacyInstall = await hasLegacyInstall(home);
  const ownedTemplates = new Set();
  for (const receipt of [await ownedCompletedReceipt(legacyState) ?
    await readCanonical(join(legacyState, 'receipt.json'), 16 << 20) : null,
    await ownedCompletedReceipt(statePaths(home).state) ? await readCanonical(statePaths(home).receipt, 16 << 20) : null]) {
    for (const entry of receipt?.entries ?? []) {
      for (const file of entry.files ?? []) {
        const match = /^\.k(?:s-kit|-skills)\/templates\/([^/]+)/.exec(file.relativePath ?? '');
        if (match) ownedTemplates.add(match[1]);
      }
    }
  }
  const moveTemplates = legacyInstall && ownedTemplates.size > 0 && await pathExists(legacyTemplates) &&
    !workspaceOccupies(home, roots, legacyTemplates);
  if (hasLegacyJournal && await pathExists(statePaths(home).receipt)) {
    const receipt = await readCanonical(statePaths(home).receipt, 16 << 20);
    requireThat(hasLegacyMarkers(home, receipt), 'Найдены одновременно ~/.k-skills и ~/.ks-kit');
  }
  if (hasCurrentJournal && await ownedLegacyState(home)) {
    const journal = await readCanonical(currentJournal, 64 << 20);
    requireThat(hasLegacyMarkers(home, journal), 'Найдены одновременно ~/.k-skills и ~/.ks-kit');
  }
  if (legacyInstall && await ownedLegacyState(home) && !(await adoptionPendingExists(home))) {
    requireThat(!(await pathExists(currentState)) &&
      (!(await pathExists(currentDir)) ||
        (await interruptedServiceDir(currentDir) && await adoptionPendingExists(home))),
    'Найдены одновременно ~/.k-skills и ~/.ks-kit');
  }
  if (moveTemplates) {
    requireThat(!(await pathExists(currentTemplates)), 'Найдены одновременно ~/.k-skills и ~/.ks-kit');
  }
  if (legacyInstall && !(await adoptionResume(home))) await assertLegacySnapshotHashes(home);
  if (hasLegacyJournal) await refuseUnrecognizedJournalAdoptTemp(home);
  if (legacyInstall) await writeAdoptionPending(home);
  if (hasLegacyJournal) {
    requireThat(!(await pathExists(currentJournal)), 'Найдены одновременно старый и новый журнал ks-kit');
    await rename(legacyJournal, currentJournal);
  }
  await renameLegacyTemps(home, home);
  const movedState = legacyInstall && (await ownedLegacyState(home) || await ownedLegacyTemps(home)) ?
    await moveOwnedEntries(legacyState, currentState, (name) => ownedStateName(home, legacyState, name),
      !(await installerCreatedServiceDir(home, legacyState))) : false;
  const movedTemplates = moveTemplates ?
    await moveOwnedEntries(legacyTemplates, currentTemplates, (name) => ownedTemplates.has(name),
      !(await installerCreatedServiceDir(home, legacyTemplates))) : false;
  if (await adoptionPendingExists(home)) await removeAdoptTemps(home);
  const changed = await rewriteLegacyState(home);
  if (legacyInstall && await installerCreatedKitHome(home)) await removeEmptyDir(legacyDir);
  if ((hasLegacyJournal || movedState || movedTemplates || changed) && !(await pathExists(currentJournal))) {
    await finishAdoption(home);
  } else if (!(await pathExists(currentJournal)) && await ownedAdoptionPending(home) &&
    !(await staleAdoptionHashes(home))) {
    await finishAdoption(home);
  }
  return hasLegacyJournal || movedState || movedTemplates || changed;
}

export async function syncDir(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function syncExistingParent(path, home) {
  while (!(await inspectPathChain(path, home, { directory: true }))) path = dirname(path);
  await syncDir(path);
}

export async function withLocks(home, roots, mode, run) {
  const opened = new Map();
  const identities = [];
  try {
    for (const path of new Set([home, ...roots])) {
      const before = await inspectPathChain(path, home, { directory: true });
      requireThat(before && before.uid === process.getuid(), 'Untrusted lock directory: ' + path);
      const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      const key = stat.dev + ':' + stat.ino;
      identities.push([path, key]);
      if (before.ino !== stat.ino || before.dev !== stat.dev || opened.has(key)) {
        await file.close();
        requireThat(before.ino === stat.ino && before.dev === stat.dev, 'Lock directory changed');
      } else {
        opened.set(key, file);
      }
    }
    for (const [, file] of [...opened].sort(([a], [b]) => a.localeCompare(b))) {
      const result = spawnSync('flock', ['-n', mode === 'shared' ? '-s' : '-x', '-E', '42', '3'],
        { stdio: ['ignore', 'ignore', 'pipe', file.fd] });
      if (result.error) throw result.error;
      requireThat(result.status !== 42, 'Another ks-kit process holds the lock');
      if (result.status !== 0) throw new Error('flock failed');
    }
    requireThat(JSON.stringify(identities) === JSON.stringify(await rootIdentities(home, roots)),
      'Lock directory changed');
    return await run(identities);
  } finally {
    await Promise.all([...opened.values()].map((file) => file.close()));
  }
}

export async function rootIdentities(home, roots) {
  const result = [];
  for (const path of new Set([home, ...roots])) {
    const info = await inspectPathChain(path, home, { directory: true });
    requireThat(info && info.uid === process.getuid(), 'Untrusted root: ' + path);
    result.push([path, info.dev + ':' + info.ino]);
  }
  return result;
}
