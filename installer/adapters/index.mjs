import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path/posix';

export const ADAPTER_VERSION = 1;

const skillDirectories = new Map([
  ['codex', { user: '.agents/skills', workspace: '.agents/skills' }],
  ['cursor', { user: '.cursor/skills', workspace: '.cursor/skills' }],
  ['antigravity', {
    user: '.gemini/config/skills',
    workspace: '.agents/skills',
    'legacy-workspace': '.agent/skills',
  }],
]);

const controlCharacters = /[\x00-\x1f\x7f]/;
const pathMetacharacters = /[\\:*?\[\]{}$`|&;<>()]/;

function isRoot(path) {
  return typeof path === 'string' && path.startsWith('/') && path !== '/' &&
    !path.endsWith('/') && path.isWellFormed() && !controlCharacters.test(path) && path === normalize(path);
}

function isRelativePath(path) {
  return typeof path === 'string' && path.isWellFormed() &&
    !controlCharacters.test(path) && !pathMetacharacters.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isObjectArray(values) {
  if (!Array.isArray(values)) return false;
  for (const value of values) {
    if (!isObject(value)) return false;
  }
  return true;
}

function problem(code, path, error) {
  return { code, path, ...(error ? { errno: error.code } : {}) };
}

async function permissionIssue(path, mode, code) {
  try {
    await access(path, mode);
    return null;
  } catch (error) {
    return problem(code, path, error);
  }
}

// Inspect each node before descending. Client executable links are handled
// separately because they are discovery evidence, never destination paths.
async function inspectTree(path, expectFile) {
  const segments = path.slice(1).split('/');
  let current = '/';
  for (const [index, segment] of segments.entries()) {
    const parent = current;
    current = join(current, segment);
    const file = expectFile && index === segments.length - 1;
    let info;

    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return { state: 'missing', path: current, parent };
      return { state: 'blocked', issue: problem('stat-failed', current, error) };
    }

    let issue;
    if (info.isSymbolicLink()) issue = problem('symlink', current);
    else if (file ? !info.isFile() : !info.isDirectory()) issue = problem('wrong-type', current);
    else if (file && info.nlink > 1) issue = problem('hardlink', current);
    else issue = await permissionIssue(current, file ? constants.R_OK : constants.X_OK, 'access-denied');
    if (issue) return { state: 'blocked', issue };
  }
  return { state: 'present', parent: dirname(path) };
}

async function executableIssue(executable) {
  if (executable == null) return { code: 'executable-unspecified' };
  if (!isRoot(executable)) return { code: 'invalid-executable' };
  try {
    if (!(await stat(executable)).isFile()) return problem('executable-wrong-type', executable);
    return await permissionIssue(executable, constants.X_OK, 'executable-inaccessible');
  } catch (error) {
    return problem(error.code === 'ENOENT' ? 'executable-missing' : 'executable-inaccessible', executable, error);
  }
}

async function resolveRoot(directories, roots) {
  if (!isObjectArray(roots) || roots.some(({ root, scope }) =>
    typeof root !== 'string' || typeof scope !== 'string'
  )) return { issue: { code: 'invalid-root' } };
  if (roots.length === 0) return { issue: { code: 'root-unspecified' } };
  const [{ root, scope }] = roots;
  if (roots.some(candidate => candidate.root !== root || candidate.scope !== scope)) {
    return { issue: { code: 'ambiguous-root', candidates: roots } };
  }
  if (!Object.hasOwn(directories, scope)) return { issue: { code: 'unsupported-scope', scope } };
  if (!isRoot(root)) return { issue: { code: 'invalid-root' } };
  const status = await inspectTree(root, false);
  if (status.state === 'blocked') return { issue: status.issue };
  if (status.state === 'missing') return { issue: problem('root-missing', status.path) };
  return { root, scope, skillDirectory: directories[scope] };
}

async function resolveTarget(client, { root, skillDirectory }, component, file) {
  const target = { component: component.id, sourcePath: file.path, slot: file.slot };
  if (!isRelativePath(component.id) || component.id.includes('/') || !isRelativePath(file.path)) {
    return { ...target, relativePath: null, fileState: 'blocked', issues: [{ code: 'invalid-path' }] };
  }
  const directory = file.slot === 'skills' ? skillDirectory :
    file.slot === 'templates' ? join('.k-skills/templates', client) : null;
  if (directory === null) {
    return { ...target, relativePath: null, fileState: 'blocked', issues: [{ code: 'unsupported-slot' }] };
  }
  const relativePath = join(directory, component.id, file.path);
  const state = await inspectTree(join(root, relativePath), true);
  const issue = state.issue ?? await permissionIssue(
    state.parent, constants.W_OK | constants.X_OK, 'destination-not-writable',
  );
  return { ...target, relativePath, fileState: state.state, issues: issue ? [issue] : [] };
}

async function resolveClient({ client, roots = [], executable = null }, components) {
  const result = {
    client, adapterVersion: ADAPTER_VERSION, root: null, scope: null,
    executable, available: false, sessionLoad: 'unavailable', issues: [], targets: [],
  };
  const directories = skillDirectories.get(client);
  if (!directories) {
    result.issues.push({ code: 'unsupported-client' });
    return result;
  }

  const clientIssue = await executableIssue(executable);
  if (clientIssue) result.issues.push(clientIssue);

  const location = await resolveRoot(directories, roots);
  if (location.issue) {
    result.issues.push(location.issue);
    return result;
  }

  const { root, scope } = location;
  result.root = root;
  result.scope = scope;
  result.available = !clientIssue;
  if (result.available) result.sessionLoad = 'unverified';
  for (const component of components) {
    for (const file of component.files) {
      result.targets.push(await resolveTarget(client, location, component, file));
    }
  }
  return result;
}

function findCollisions(clients) {
  const byPath = new Map();
  for (const [clientIndex, client] of clients.entries()) {
    for (const [targetIndex, target] of client.targets.entries()) {
      if (target.relativePath === null) continue;
      const path = join(client.root, target.relativePath);
      if (!byPath.has(path)) byPath.set(path, []);
      byPath.get(path).push({ clientIndex, targetIndex });
    }
  }

  const conflicts = [];
  for (const [path, targets] of byPath) {
    if (targets.length > 1) conflicts.push({ code: 'duplicate-destination', path, targets });
    for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) {
      if (byPath.has(parent)) {
        conflicts.push({
          code: 'overlapping-destinations', path, ancestorPath: parent,
          targets: [...byPath.get(parent), ...targets],
        });
      }
    }
  }
  return conflicts;
}

/**
 * Inspect explicit client roots and selected, manifest-validated components.
 * Pass components: [] for discovery. Present files still require an ownership
 * check by the planner. Treat this result as a snapshot and resolve it again
 * under the writer's lock before any change. An executable and a usable root
 * only establish availability. Session loading still requires observation.
 */
export async function resolveAdapters(input) {
  if (!isObject(input) || !isObjectArray(input.clients) || !isObjectArray(input.components) ||
      input.components.some(component => !isObjectArray(component.files))) {
    throw new TypeError('Expected client and component object arrays, with a files object array for each component');
  }
  const { clients, components } = input;
  const results = [];
  for (const client of clients) results.push(await resolveClient(client, components));
  return { clients: results, conflicts: findCollisions(results) };
}
