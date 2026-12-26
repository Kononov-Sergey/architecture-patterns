import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat, statfs } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareVersions, expectedMode, fields, fileLimit, hashPattern, idPattern,
  pathPattern, totalLimit } from './release.mjs';
import { absolutePath, digest, inspectPathChain, readOrdinary, requireThat, within } from './state.mjs';

export const clientNames = ['codex', 'cursor', 'antigravity'];
const clientExecutableAliases = new Map([
  ['cursor', 'cursor-agent'],
  ['antigravity', 'agy'],
]);
export const pairKey = ({ client, id }) => client + '/' + id;

export async function findExecutable(name, env) {
  for (const dir of (env.PATH ?? '').split(':').filter((path) => path.startsWith('/'))) {
    const path = resolve(dir, name);
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    }
  }
  return null;
}

export async function discoverClients(env, roots) {
  const home = env.HOME;
  requireThat(absolutePath(home) && home !== '/', 'HOME must be an absolute real directory');
  const homeStat = await inspectPathChain(home, home, { directory: true });
  requireThat(homeStat?.uid === process.getuid(), 'Untrusted HOME');
  const clients = [];
  for (const client of clientNames) {
    const alias = clientExecutableAliases.get(client);
    const executable = await findExecutable(client, env) ??
      (alias ? await findExecutable(alias, env) : null);
    clients.push({ client, scope: 'user', root: home, executable });
    for (const item of roots.filter((root) => root.client === client)) {
      requireThat(absolutePath(item.root) && item.root !== home && within(home, item.root),
        'Workspace must be a strict subdirectory of HOME: ' + item.root);
      for (const reserved of [join(home, '.ks-kit/state'), join(home, '.ks-kit-journal.json'),
        join(home, '.k-skills/state'), join(home, '.k-skills-journal.json')]) {
        requireThat(!within(reserved, item.root) && !within(item.root, reserved), 'Reserved workspace: ' + item.root);
      }
      requireThat(!relative(home, item.root).startsWith('.ks-kit-journal') &&
        !relative(home, item.root).startsWith('.k-skills-journal'), 'Reserved workspace: ' + item.root);
      const info = await inspectPathChain(item.root, home, { directory: true });
      requireThat(info?.uid === process.getuid(), 'Untrusted workspace: ' + item.root);
      clients.push({ ...item, executable });
    }
  }
  return clients;
}

export async function resolveComponent(release, client, component) {
  const { resolveAdapters } = await import(pathToFileURL(join(release.root, 'installer/adapters/index.mjs')).href);
  const { clients: [result] } = await resolveAdapters({
    clients: [{ client: client.client, executable: client.executable, roots: [{ root: client.root, scope: client.scope }] }],
    components: [component],
  });
  return result;
}

export function validateFileState(file) {
  requireThat(Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= fileLimit &&
    typeof file.sha256 === 'string' && hashPattern.test(file.sha256) &&
    ['0600', '0700'].includes(file.mode), 'Invalid file state');
}

export async function currentFile(path, home) {
  const current = await readOrdinary(path, home, fileLimit);
  return current ? { bytes: current.bytes.length, sha256: digest(current.bytes),
    mode: current.mode.toString(8).padStart(4, '0') } : null;
}

export function sameFile(a, b) {
  return a === null || b === null ? a === b : a.bytes === b.bytes && a.sha256 === b.sha256 && a.mode === b.mode;
}

function checkOwnedPaths(entries) {
  const paths = new Set();
  for (const entry of entries) {
    for (const file of entry.files) {
      const path = join(entry.root, file.relativePath);
      requireThat(!paths.has(path), 'Conflicting destination: ' + path);
      paths.add(path);
    }
  }
  for (const path of paths) {
    for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) {
      requireThat(!paths.has(parent), 'Overlapping destination: ' + path);
    }
  }
}

export function checkDependencies(entries) {
  const pairs = new Map(entries.map((entry) => [pairKey(entry), entry]));
  const complete = new Set();
  const active = new Set();
  function visit(entry) {
    const key = pairKey(entry);
    requireThat(!active.has(key), 'Dependency cycle: ' + key);
    if (complete.has(key)) return;
    active.add(key);
    for (const dep of entry.requires) {
      const other = pairs.get(pairKey({ client: entry.client, id: dep.id }));
      requireThat(other?.version === dep.version, 'Unsatisfied dependency: ' + key + ' → ' + dep.id);
      visit(other);
    }
    active.delete(key);
    complete.add(key);
  }
  for (const entry of entries) visit(entry);
}

export async function validateEntries(entries, clients, release) {
  requireThat(Array.isArray(entries) && entries.length <= 768, 'Invalid receipt entries');
  const pairs = new Set();
  const budgets = new Map();
  for (const entry of entries) {
    fields(entry, ['client', 'id', 'kind', 'source', 'distribution', 'sourceDir', 'manifestSchema',
      'release', 'version', 'root', 'scope', 'adapterVersion', 'requires', 'validator', 'files']);
    const key = pairKey(entry);
    requireThat(!pairs.has(key) && [1, 2].includes(entry.manifestSchema) && entry.adapterVersion === 1 &&
      typeof entry.id === 'string' && idPattern.test(entry.id) && ['skill', 'template'].includes(entry.kind) &&
      typeof entry.source === 'string' && idPattern.test(entry.source) &&
      ['repack', 'external'].includes(entry.distribution) &&
      typeof entry.sourceDir === 'string' && (entry.sourceDir === '.' || pathPattern.test(entry.sourceDir)) &&
      (entry.validator === null || (entry.validator === 'architecture-patterns' && entry.id === 'architecture-patterns'
        && entry.kind === 'skill')), 'Invalid receipt entry: ' + key);
    pairs.add(key);
    compareVersions(entry.release, entry.version);
    const client = clients.find((candidate) => candidate.client === entry.client && candidate.root === entry.root &&
      candidate.scope === entry.scope);
    requireThat(client, 'Workspace needs explicit authorization: ' + entry.root);
    requireThat(Array.isArray(entry.requires) && entry.requires.length <= 256, 'Invalid receipt dependencies');
    const depIds = new Set();
    for (const dep of entry.requires) {
      fields(dep, ['id', 'version']);
      requireThat(typeof dep.id === 'string' && idPattern.test(dep.id) && !depIds.has(dep.id), 'Invalid dependency');
      compareVersions(dep.version, dep.version);
      depIds.add(dep.id);
    }
    requireThat(Array.isArray(entry.files) && entry.files.length > 0 && entry.files.length <= 2000, 'Invalid receipt files');
    for (const file of entry.files) {
      fields(file, ['path', 'relativePath', 'slot', 'bytes', 'sha256', 'mode']);
      validateFileState(file);
      requireThat(typeof file.path === 'string' && pathPattern.test(file.path) &&
        file.slot === (entry.kind === 'skill' ? 'skills' : 'templates') &&
        file.mode === expectedMode(entry, file, entry.manifestSchema), 'Invalid receipt path or mode');
      requireThat(file.mode !== '0700' || (file.bytes === 24724 &&
        file.sha256 === '90393f85b95b78bff1b039744bdfb09dc88ff2b430e1c3df687ee6f449c97214'),
      'Unexpected executable payload in receipt');
    }
    const adapter = await resolveComponent(release, client, entry);
    requireThat(adapter.targets.length === entry.files.length && adapter.targets.every((target, index) =>
      target.relativePath && target.relativePath === entry.files[index].relativePath), 'Receipt destination mismatch');
    const [count, bytes] = budgets.get(entry.client) ?? [0, 0];
    const budget = [count + entry.files.length, bytes + entry.files.reduce((sum, file) => sum + file.bytes, 0)];
    requireThat(budget[0] <= 2000 && budget[1] <= totalLimit, 'Receipt budget exceeded');
    budgets.set(entry.client, budget);
  }
  checkOwnedPaths(entries);
  checkDependencies(entries);
}

export async function mountOptions(path, mountinfo) {
  const text = mountinfo ?? await readFile('/proc/self/mountinfo', 'utf8');
  let chosen = [];
  let length = -1;
  for (const line of text.trim().split('\n')) {
    const [prefix, suffix] = line.split(' - ');
    const parts = prefix.split(' ');
    const root = parts[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    if (root && within(root, path) && root.length >= length) {
      chosen = [...parts[5].split(','), suffix?.split(' ')[0]];
      length = root.length;
    }
  }
  if (length === -1) throw new Error('Cannot determine local filesystem');
  return chosen;
}

export async function checkLocal(path, mountinfo) {
  const options = await mountOptions(path, mountinfo);
  let probe = path;
  let filesystem;
  while (true) {
    try {
      filesystem = await statfs(probe);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || probe === '/') throw error;
      probe = dirname(probe);
    }
  }
  const remoteTypes = [0x6969, 0xff534d42, 0x517b, 0xfe534d42, 0x01021997];
  if (remoteTypes.includes(filesystem.type >>> 0) ||
      options.some((type) => /^(?:nfs4?|cifs|smb3?|9p|fuse\.sshfs)$/.test(type ?? ''))) {
    throw new Error('Unsupported network filesystem: ' + path);
  }
  return options;
}

// Expand within one client and scope. A version change can also require
// upgrading a previously installed consumer of that exact version.
export function expandSelection(selection, before, release) {
  const selected = new Map();
  function add({ client, scope, id }) {
    const key = pairKey({ client, id });
    const existing = selected.get(key);
    requireThat(!existing || existing.scope === scope, 'Выберите одну область для ' + key);
    if (existing) return;
    const component = release.components.get(id);
    requireThat(component, 'Component unavailable for action: ' + key);
    selected.set(key, { client, scope, id });
    for (const dep of component.requires) add({ client, scope, id: dep.id });
    for (const entry of before) {
      if (entry.client === client && entry.requires.some((dep) => dep.id === id && dep.version !== component.version)) {
        add(entry);
      }
    }
  }
  for (const item of selection) add(item);
  return [...selected.values()];
}

export async function buildPlan({ action, release, selection, clients, receipt, prepared, home, env, mountinfo }) {
  const before = receipt?.entries ?? [];
  await validateEntries(before, clients, release);
  const entries = new Map(before.map((entry) => [pairKey(entry), entry]));
  const operations = [];
  const needed = new Set();
  const requested = new Set(selection.map(pairKey));
  requireThat(requested.size === selection.length, 'Выберите одну область для каждого скилла клиента');
  const expanded = action === 'install' || action === 'update' ? expandSelection(selection, before, release) : selection;
  const included = expanded.map(pairKey).filter((key) => !requested.has(key));
  const downgrades = [];
  for (const item of expanded) {
    const key = pairKey(item);
    const prior = entries.get(key);
    const client = clients.find((c) => c.client === item.client && c.scope === item.scope);
    requireThat(client && (!prior || (client.root === prior.root && client.scope === prior.scope)), 'Client root changed: ' + key);
    const component = release.components.get(item.id);
    requireThat(component && (action === 'install' || (action === 'update' && receipt) || prior), 'Component unavailable for action: ' + key);
    const adapter = await resolveComponent(release, client, component);
    const blocked = adapter.targets.find((target) => !target.relativePath || target.issues.length);
    requireThat(adapter.available, 'Клиент недоступен: ' + key);
    if (blocked) {
      const issue = blocked.issues[0];
      const hint = issue?.code === 'symlink' ? 'Символическая ссылка. Существующая установка сохранена' :
        'Путь недоступен для записи';
      requireThat(false, hint + ': ' + (issue?.path ?? key));
    }
    const oldFiles = new Map((prior?.files ?? []).map((file) => [file.relativePath, file]));
    const nextFiles = [];
    const distribution = release.sources.get(component.source).distribution;
    if (prior && ['reinstall', 'restore'].includes(action)) {
      requireThat(prior.release === release.manifest.release, 'Use the verified local archive for ' + prior.release);
    }
    if (prior && action === 'install') {
      requireThat(prior.release === release.manifest.release, 'Select update for ' + key);
    }
    if (prior && compareVersions(component.version, prior.version) < 0) downgrades.push(key);
    for (const [i, file] of component.files.entries()) {
      const { relativePath } = adapter.targets[i];
      const path = join(client.root, relativePath);
      const priorFile = oldFiles.get(relativePath);
      oldFiles.delete(relativePath);
      const current = await currentFile(path, home);
      requireThat(!current || (priorFile && sameFile(current, priorFile)), 'Foreign file or local edit: ' + path);
      requireThat(current || !priorFile || action === 'restore', 'Restore missing file first: ' + path);
      const itemSpec = release.catalog[component.id]?.files[file.path];
      const sha256 = itemSpec?.resultSha256 ?? file.sha256;
      const body = prepared?.get(component.id + '/' + file.path);
      const bytes = itemSpec?.resultSha256 === undefined ? file.bytes :
        (body?.length ?? (priorFile?.sha256 === sha256 ? priorFile.bytes : null));
      const after = { ...file, relativePath, bytes, sha256 };
      nextFiles.push(after);
      const change = action === 'reinstall' || !sameFile(current, after);
      if (action === 'restore') {
        requireThat(priorFile && (bytes === null || sameFile(priorFile, after)), 'Restore release does not match receipt');
      }
      if (!change) continue;
      requireThat(action !== 'install' || !prior, 'Select update for ' + key);
      const options = await checkLocal(path, mountinfo);
      if (file.mode === '0700') {
        requireThat(!options.includes('noexec'), 'Executable destination is mounted noexec');
        const python = await findExecutable('python3', env);
        requireThat(python && await findExecutable('env', { PATH: '/usr/bin' }), 'Python 3.9+ required for pr-wait');
        const result = spawnSync(python, ['--version'], { env, encoding: 'utf8' });
        const version = /^Python (\d+\.\d+\.\d+)/.exec(result.stdout ?? '')?.[1];
        requireThat(result.status === 0 && version && compareVersions(version, '3.9.0') >= 0,
          'Python 3.9+ required for pr-wait');
      }
      needed.add(component.id);
      operations.push({ path, before: current, after: { bytes, sha256, mode: file.mode }, key, sourcePath: file.path });
    }
    for (const [relativePath, old] of oldFiles) {
      requireThat(action === 'update', 'File set differs from receipt');
      const path = join(client.root, relativePath);
      await checkLocal(path, mountinfo);
      requireThat(sameFile(await currentFile(path, home), old), 'Missing or edited file: ' + path);
      operations.push({ path, before: { bytes: old.bytes, sha256: old.sha256, mode: old.mode },
        after: null, key, sourcePath: old.path });
    }
    if (action === 'restore') continue;
    entries.set(key, {
      client: item.client, id: item.id, kind: component.kind, source: component.source, distribution,
      sourceDir: component.sourceDir, manifestSchema: release.manifest.schema, release: release.manifest.release,
      version: component.version, root: client.root, scope: client.scope, adapterVersion: adapter.adapterVersion,
      requires: component.requires, validator: component.validator, files: nextFiles,
    });
  }
  const after = [...entries.values()].sort((a, b) => pairKey(a).localeCompare(pairKey(b)));
  const oldOwners = new Map(before.flatMap((entry) => entry.files.map((file) =>
    [join(entry.root, file.relativePath), pairKey(entry)])));
  const contenderPaths = new Map(oldOwners);
  for (const entry of after) {
    for (const file of entry.files) {
      const path = join(entry.root, file.relativePath);
      requireThat(!oldOwners.has(path) || oldOwners.get(path) === pairKey(entry), 'Path owned by another component: ' + path);
      contenderPaths.set(path, pairKey(entry));
    }
  }
  for (const [path, owner] of contenderPaths) {
    for (let ancestor = dirname(path); ancestor !== '/'; ancestor = dirname(ancestor)) {
      requireThat(!contenderPaths.has(ancestor) || contenderPaths.get(ancestor) === owner,
        'Path overlaps another component: ' + path);
    }
  }
  checkOwnedPaths(after);
  checkDependencies(after);
  if (after.every((entry) => entry.files.every((file) => file.bytes !== null))) {
    await validateEntries(after, clients, release);
  }
  return { action, version: release.manifest.release, before: receipt, after, operations, included, needed: [...needed], downgrades };
}
