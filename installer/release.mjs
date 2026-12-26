import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { expectedPackage, packagePins, releaseContract, releaseLicenses } from './pins.mjs';
import { digest, parseStrictJson, readOrdinary, requireThat, within } from './state.mjs';

export const fileLimit = 1 << 20;
export const totalLimit = 16 << 20;
export const pathPattern = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export const hashPattern = /^[a-f0-9]{64}$/;
export const idPattern = /^[a-z0-9][a-z0-9-]*$/;
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const slots = { skill: 'skills', rule: 'rules', ci: 'ci', template: 'templates' };
const profiles = { planning: 'rule', review: 'rule', ci: 'ci', templates: 'template' };
const checkoutRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');

export function fields(value, expected) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key)),
  'Unexpected or missing fields: ' + expected.join(', '));
}

function versionParts(value) {
  const match = typeof value === 'string' && versionPattern.exec(value);
  requireThat(match && match[0] === value && !(match[4]?.split('.').some((part) => /^0[0-9]+$/.test(part))),
    'Invalid version: ' + value);
  return match.slice(1, 5);
}

export function compareVersions(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return BigInt(x[i]) < BigInt(y[i]) ? -1 : 1;
  }
  if (x[3] === y[3]) return 0;
  if (!x[3] || !y[3]) return x[3] ? -1 : 1;
  const left = x[3].split('.');
  const right = y[3].split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    const an = /^[0-9]+$/.test(left[i]);
    const bn = /^[0-9]+$/.test(right[i]);
    if (an !== bn) return an ? -1 : 1;
    return (an ? BigInt(left[i]) < BigInt(right[i]) : left[i] < right[i]) ? -1 : 1;
  }
  return Math.sign(left.length - right.length);
}

export function expectedMode(component, file, schema) {
  return schema === 2 && component.id === 'babysit-pr' && component.kind === 'skill' &&
    ['ks-kit-bundled', 'k-skills-bundled'].includes(component.source) && component.distribution === 'repack' &&
    component.sourceDir === 'skills/babysit-pr' && file.slot === 'skills' &&
    file.path === 'scripts/pr-wait' ? '0700' : '0600';
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function indexed(entries, limit = 256) {
  requireThat(Array.isArray(entries) && entries.length <= limit, 'Invalid record list');
  const result = new Map();
  for (const entry of entries) {
    requireThat(matches(idPattern, entry?.id) && !result.has(entry.id), 'Invalid or duplicate ID');
    result.set(entry.id, entry);
  }
  return result;
}

function uniquePaths(paths) {
  const seen = new Set();
  for (const path of paths.sort()) {
    requireThat(!seen.has(path), 'Duplicate path: ' + path);
    let slash = path.lastIndexOf('/');
    while (slash > 0) {
      requireThat(!seen.has(path.slice(0, slash)), 'File and directory collision: ' + path);
      slash = path.lastIndexOf('/', slash - 1);
    }
    seen.add(path);
  }
}

export function parseReleaseManifest(raw, catalog, runtime = process.versions.node) {
  const manifest = parseStrictJson(raw);
  fields(manifest, ['schema', 'release', 'minNode', 'sources', 'components', 'profile']);
  requireThat(manifest.schema === 1 || manifest.schema === 2, 'Unsupported manifest schema');
  versionParts(manifest.release);
  requireThat(matches(/^\d+\.\d+\.\d+$/, manifest.minNode) &&
    compareVersions(manifest.minNode, '20.19.0') >= 0 &&
    compareVersions(runtime, manifest.minNode) >= 0, 'Unsupported Node version');
  const sources = indexed(manifest.sources);
  const components = indexed(manifest.components);
  requireThat(sources.size > 0 && components.size > 0, 'Empty release');
  for (const source of sources.values()) {
    fields(source, ['id', 'owner', 'license', 'origin', 'url', 'revision', 'version', 'bytes', 'sha256',
      'update', 'distribution']);
    for (const key of ['owner', 'license']) {
      requireThat(source[key] === null || (typeof source[key] === 'string' && /\S/.test(source[key])),
        'Invalid source metadata');
    }
    if (source.version !== null) versionParts(source.version);
    requireThat(source.revision === null || matches(/^[a-f0-9]{40}$/, source.revision), 'Invalid revision');
    requireThat((source.bytes === null && source.sha256 === null) ||
      (Number.isSafeInteger(source.bytes) && source.bytes > 0 && matches(hashPattern, source.sha256)),
    'Invalid source artifact pin');
    requireThat(['repack', 'external'].includes(source.distribution) &&
      ['release-package', 'pinned-revision'].includes(source.update), 'Invalid source policy');
    for (const key of ['origin', 'url']) {
      if (source[key] === null) continue;
      requireThat(typeof source[key] === 'string' && /^https:\/\/[^\s\\]+$/.test(source[key]), 'Invalid source URL');
      const url = new URL(source[key]);
      requireThat(!url.username && !url.password && url.port !== '0', 'Invalid source URL');
    }
  }
  let total = 0;
  let count = 0;
  const sourcePaths = new Map([...sources.keys()].map((id) => [id, []]));
  const external = new Set();
  for (const component of components.values()) {
    fields(component, ['id', 'kind', 'version', 'source', 'sourceDir', 'requires', 'validator', 'files']);
    versionParts(component.version);
    const source = sources.get(component.source);
    requireThat(source && Object.hasOwn(slots, component.kind) &&
      (component.sourceDir === '.' || matches(pathPattern, component.sourceDir)), 'Invalid component source');
    requireThat(component.validator === null ||
      (component.validator === 'architecture-patterns' && component.id === 'architecture-patterns' &&
        component.kind === 'skill'), 'Unknown validator');
    requireThat(Array.isArray(component.files) && component.files.length > 0, 'Missing component files');
    const spec = source.distribution === 'external' ? catalog?.[component.id] : undefined;
    if (source.distribution === 'external') {
      fields(spec, ['repository', 'revision', 'files']);
      requireThat(source.revision === spec.revision && source.origin === 'https://github.com/' + spec.repository &&
        spec.files && Object.keys(spec.files).length === component.files.length, 'External source mismatch');
      external.add(component.id);
    }
    const paths = [];
    for (const file of component.files) {
      fields(file, ['path', 'slot', 'bytes', 'sha256', 'mode']);
      requireThat(matches(pathPattern, file.path) && matches(hashPattern, file.sha256) &&
        file.slot === slots[component.kind] && file.bytes > 0 && Number.isSafeInteger(file.bytes) &&
        file.bytes <= fileLimit, 'Invalid manifest file');
      requireThat(file.mode === expectedMode({ ...component, distribution: 'repack' },
        file, manifest.schema) && (file.mode !== '0700' || source.distribution === 'repack'),
      'Invalid manifest mode or executable source');
      requireThat(file.mode !== '0700' || (file.bytes === 24724 &&
        file.sha256 === '90393f85b95b78bff1b039744bdfb09dc88ff2b430e1c3df687ee6f449c97214'),
      'Unexpected executable payload');
      if (spec) {
        const item = spec.files[file.path];
        requireThat(item?.sha256 === file.sha256 && item.bytes === file.bytes &&
          (item.resultSha256 === undefined || matches(hashPattern, item.resultSha256)), 'External file mismatch');
      }
      paths.push(file.path);
      sourcePaths.get(component.source).push(
        component.sourceDir === '.' ? file.path : component.sourceDir + '/' + file.path);
      total += file.bytes;
      count++;
    }
    requireThat(component.kind !== 'skill' || paths.includes('SKILL.md'), 'Missing SKILL.md');
    for (const dependency of indexed(component.requires).values()) {
      fields(dependency, ['id', 'version']);
      requireThat(components.get(dependency.id)?.version === dependency.version, 'Unsatisfied dependency');
    }
  }
  requireThat(count <= 2000 && total <= totalLimit, 'Manifest budget exceeded');
  for (const paths of sourcePaths.values()) uniquePaths(paths);
  requireThat(Object.keys(catalog ?? {}).every((id) => external.has(id)), 'Unexpected external catalog entry');
  fields(manifest.profile, [...Object.keys(profiles), 'roles']);
  for (const [key, list] of Object.entries(manifest.profile)) {
    requireThat(Array.isArray(list) && list.length <= 256 && new Set(list).size === list.length &&
      list.every((id) => typeof id === 'string' && /\S/.test(id) &&
        (key === 'roles' || components.get(id)?.kind === profiles[key])), 'Invalid profile: ' + key);
  }
  const visiting = new Set();
  const complete = new Set();
  function visit(id) {
    requireThat(!visiting.has(id), 'Dependency cycle: ' + id);
    if (complete.has(id)) return;
    visiting.add(id);
    for (const { id: dependency } of components.get(id).requires) visit(dependency);
    visiting.delete(id);
    complete.add(id);
  }
  for (const id of components.keys()) visit(id);
  return { manifest, catalog, sources, components };
}

export async function verifyPackagePins(root) {
  const checkout = root === checkoutRoot && !(await readOrdinary(join(root, 'manifest.json'), root, 2 << 20));
  const checked = new Map();
  for (const [name, hash] of Object.entries(packagePins)) {
    const source = checkout && ['manifest.json', 'package.json'].includes(name) ? 'release/' + name : name;
    const input = await readOrdinary(join(root, source), root, 2 << 20);
    requireThat(input && digest(input.bytes) === hash, 'Package pin mismatch: ' + name);
    checked.set(name, input.bytes);
  }
  return checked;
}

function validateReleasePackage(release, metadata, license) {
  const { manifest, catalog, sources, components } = release;
  const { version } = expectedPackage;
  const { schema, minNode, counts, bundledSource, externalSource, externalIds } = releaseContract;
  const bundledId = bundledSource.id;
  requireThat(manifest.schema === schema && manifest.release === version && manifest.minNode === minNode &&
    Object.values(manifest.profile).every((list) => list.length === 0), 'Unexpected release profile or version');
  requireThat(isDeepStrictEqual(sources.get(bundledId), {
    ...bundledSource, version,
  }), 'Unexpected bundled source metadata');

  fields(catalog, externalIds);
  requireThat(sources.size === 1 + externalIds.length && digest(license) === releaseLicenses.sha256, 'Unexpected sources or root MIT license');
  const bundled = [];
  let externalFiles = 0;
  for (const component of components.values()) {
    const { id, files } = component;
    requireThat(component.version === version && component.sourceDir === 'skills/' + id &&
      component.kind === 'skill' &&
      isDeepStrictEqual(component.requires, (releaseContract.requires[id] ?? []).map((id) => ({ id, version }))) &&
      component.validator === (id === 'architecture-patterns' ? id : null), 'Unexpected release component: ' + id);
    if (component.source === bundledId) {
      requireThat(!externalIds.includes(id) && files.some((file) => releaseLicenses.names.includes(file.path)),
        'Unexpected bundled component or missing license: ' + id);
      bundled.push(component);
      continue;
    }
    const spec = catalog[id];
    requireThat(externalIds.includes(id) && matches(/^[A-Za-z0-9_][A-Za-z0-9._-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*$/, spec?.repository) &&
      matches(/^[a-f0-9]{40}$/, spec.revision), 'Invalid external descriptor: ' + id);
    requireThat(isDeepStrictEqual(sources.get(component.source), {
      ...externalSource, id: 'external-' + id, origin: 'https://github.com/' + spec.repository,
      revision: spec.revision,
    }), 'Unexpected external source: ' + id);
    for (const file of Object.values(spec.files)) {
      const hasSource = Object.hasOwn(file, 'source');
      const key = hasSource ? 'source' : 'local';
      fields(file, [key, 'bytes', 'sha256', ...(Object.hasOwn(file, 'resultSha256') ? ['resultSha256'] : [])]);
      requireThat(matches(pathPattern, file[key]), 'Invalid external file path: ' + id);
    }
    externalFiles += files.length;
  }
  const bundledFiles = bundled.flatMap(({ files }) => files);
  requireThat(bundled.length === counts.bundled && bundledFiles.length === counts.bundledFiles &&
    bundledFiles.filter((file) => releaseLicenses.names.includes(file.path)).length === counts.licenses &&
    bundledFiles.filter((file) => file.mode === '0700').length === counts.executables &&
    components.size === counts.bundled + externalIds.length && externalFiles === counts.externalFiles, 'Unexpected release counts');
  for (const id of releaseLicenses.skills) {
    const file = components.get(id)?.files.find(({ path }) => path === 'LICENSE');
    requireThat(file?.bytes === license.length && file.sha256 === releaseLicenses.sha256,
      'Unexpected MIT license: ' + id);
  }
  const dirs = bundled.map(({ id }) => id).sort().map((id) => 'skills/' + id + '/');
  requireThat(isDeepStrictEqual(metadata, { ...expectedPackage, files: [...expectedPackage.files, ...dirs] }),
    'Package metadata mismatch');
}

export async function loadRelease(root = checkoutRoot) {
  const checked = await verifyPackagePins(root);
  const catalog = parseStrictJson(checked.get('external/sources.json'));
  const release = parseReleaseManifest(checked.get('manifest.json'), catalog);
  const metadata = parseStrictJson(checked.get('package.json'));
  validateReleasePackage(release, metadata, checked.get('LICENSE'));
  return { ...release, root };
}

export async function prepareSelection(release, ids, inputs = {}) {
  const result = new Map();
  const external = [];
  for (const id of ids) {
    const component = release.components.get(id);
    if (release.sources.get(component.source).distribution === 'external') {
      external.push(id);
      continue;
    }
    for (const file of component.files) {
      const input = await readOrdinary(resolve(release.root, component.sourceDir, file.path), release.root, fileLimit);
      requireThat(input && input.bytes.length === file.bytes && digest(input.bytes) === file.sha256,
        'Bundled file mismatch: ' + id + '/' + file.path);
      result.set(id + '/' + file.path, input.bytes);
    }
  }
  if (external.length === 0) return result;
  const { home, localRoot, allowDownload } = inputs;
  const temporary = await realpath(tmpdir());
  requireThat(!within(release.root, temporary) && (!home || !within(home, temporary)),
    'External staging needs a temporary directory outside the package and HOME');
  const stage = await mkdtemp(join(temporary, 'ks-kit-'));
  try {
    const destination = join(stage, 'outputs');
    const { prepareExternal } = await import(pathToFileURL(join(release.root, 'external/prepare.mjs')).href);
    const output = await prepareExternal({ ids: external, destination, localRoot, allowDownload });
    const expected = external.flatMap((id) => release.components.get(id).files.map((file) => id + '/' + file.path));
    requireThat(resolve(output.directory) === destination && output.files.length === expected.length,
      'Unexpected external output');
    const reported = new Map(output.files.map((file) => [file.path, file]));
    for (const name of expected) {
      const slash = name.indexOf('/');
      const spec = release.catalog[name.slice(0, slash)].files[name.slice(slash + 1)];
      const entry = reported.get(name);
      const input = await readOrdinary(join(destination, name), destination, fileLimit, 0o600);
      requireThat(input && entry?.bytes === input.bytes.length && entry.sha256 === digest(input.bytes) &&
        entry.sha256 === (spec.resultSha256 ?? spec.sha256) &&
        (spec.resultSha256 !== undefined || spec.bytes === entry.bytes), 'External output mismatch: ' + name);
      result.set(name, input.bytes);
    }
    return result;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
