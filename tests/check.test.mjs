import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseMarkdown, resolveSkillRoot } from '../validators/check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'validators', 'check.mjs');
const selected = resolveSkillRoot();
if (!selected.ok) throw new Error(selected.message);
const skillRoot = selected.root;
const isDefault = selected.source === 'default';
const expectedDefaultRoot = path.resolve(repoRoot, 'skills', 'architecture-patterns');
const STRIPE_DUP = 'https://docs.stripe.com/webhooks#handle-duplicate-events';

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function listPublicTree(root, requireAssets = false) {
  const real = fs.realpathSync(root);
  const entries = [];
  const walk = (rel) => {
    const abs = path.join(real, rel);
    const st = fs.lstatSync(abs);
    const posix = rel.split(path.sep).join('/');
    if (st.isSymbolicLink()) throw new Error(`symlink rejected: ${posix}`);
    if (st.isDirectory()) {
      entries.push({ rel: posix, type: 'dir' });
      for (const name of fs.readdirSync(abs).sort()) walk(path.join(rel, name));
      return;
    }
    if (!st.isFile()) throw new Error(`special file rejected: ${posix}`);
    entries.push({ rel: posix, type: 'file' });
  };
  for (const name of ['SKILL.md', 'README.md']) {
    if (!fs.lstatSync(path.join(real, name)).isFile()) throw new Error(`unsafe file ${name}`);
    entries.push({ rel: name, type: 'file' });
  }
  if (!fs.lstatSync(path.join(real, 'references')).isDirectory()) throw new Error('unsafe directory references');
  walk('references');
  try {
    if (!fs.lstatSync(path.join(real, 'assets')).isDirectory()) throw new Error('unsafe directory assets');
    walk('assets');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (requireAssets) throw new Error('assets missing');
  }
  if (requireAssets && !entries.some((entry) => entry.rel === 'assets/icon.svg' && entry.type === 'file')) {
    throw new Error('assets/icon.svg missing');
  }
  return { real, entries };
}

function copyPublicCorpus(t, sourceRoot = skillRoot) {
  const { real: source, entries } = listPublicTree(sourceRoot, isDefault);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-patterns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['SKILL.md', 'README.md']) {
    fs.copyFileSync(path.join(source, name), path.join(dir, name));
  }
  fs.cpSync(path.join(source, 'references'), path.join(dir, 'references'), { recursive: true });
  if (entries.some((entry) => entry.rel === 'assets')) {
    fs.cpSync(path.join(source, 'assets'), path.join(dir, 'assets'), { recursive: true });
  }
  return dir;
}

function runCli({ entry = cliPath, args = [], cwd = repoRoot, env = {}, root } = {}) {
  const childEnv = { ...process.env, ...env };
  if (
    !Object.hasOwn(env, 'ARCHITECTURE_PATTERNS_ROOT') &&
    root === undefined &&
    args.every((arg) => arg !== '--root' && !String(arg).startsWith('--root='))
  ) {
    delete childEnv.ARCHITECTURE_PATTERNS_ROOT;
  }
  const finalArgs = [entry, ...args];
  if (root !== undefined) finalArgs.push('--root', root);
  return spawnSync(process.execPath, finalArgs, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
  });
}

function withCopy(t, mutate) {
  const dir = copyPublicCorpus(t);
  if (mutate) mutate(dir);
  return dir;
}

function safeNotePath(root, note) {
  if (typeof note !== 'string' || !note.endsWith('.md') || note.includes('?') || note.includes('#') || path.isAbsolute(note)) {
    throw new Error(`invalid note ${note}`);
  }
  const realRoot = fs.realpathSync(root);
  const notesRoot = fs.realpathSync(path.join(realRoot, 'references', 'notes'));
  const joined = path.resolve(realRoot, 'references', note);
  if (!isInside(notesRoot, joined)) throw new Error(`note outside references/notes: ${note}`);
  const st = fs.lstatSync(joined);
  if (!st.isFile()) throw new Error(`unsafe note ${note}`);
  const realFile = fs.realpathSync(joined);
  if (!isInside(notesRoot, realFile)) throw new Error(`unsafe note ${note}`);
  return realFile;
}

const selectedTree = listPublicTree(skillRoot, isDefault);
const compatTree = isDefault ? listPublicTree(repoRoot, true) : null;
if (isDefault && selectedTree.real !== fs.realpathSync(expectedDefaultRoot)) {
  throw new Error(`default root mismatch: ${skillRoot}`);
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function write(file, text) {
  fs.writeFileSync(file, text);
}

function loadGraph(root) {
  const file = path.join(root, 'references', 'graph.json');
  if (!fs.lstatSync(file).isFile()) throw new Error('unsafe graph');
  return JSON.parse(read(file));
}

function saveGraph(root, graph) {
  write(path.join(root, 'references', 'graph.json'), `${JSON.stringify(graph, null, 2)}\n`);
}

function webhookSourceUrl(root) {
  return loadGraph(root).sources['webhook-inbox'].url;
}

function meaningfulExcerpt(markdown) {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s{0,3}#{1,6}\s+/.test(line))
    .join('\n')
    .trim();
}

function consumerQuery(root, topicId) {
  const graph = loadGraph(root);
  if (!graph.topics || !Object.hasOwn(graph.topics, topicId)) {
    throw new Error(`unknown topic ${topicId}`);
  }
  const topic = graph.topics[topicId];
  const ids = [topicId, ...topic.related];
  return ids.map((id) => {
    if (!Object.hasOwn(graph.topics, id)) throw new Error(`unresolved neighbor ${id}`);
    const entry = graph.topics[id];
    const notePath = safeNotePath(root, entry.note);
    const excerpt = meaningfulExcerpt(read(notePath));
    if (!excerpt) throw new Error(`empty excerpt ${id}`);
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) {
      throw new Error(`empty sources ${id}`);
    }
    const sources = entry.sources.map((sourceId) => {
      if (!Object.hasOwn(graph.sources, sourceId)) throw new Error(`unresolved source ${sourceId}`);
      const source = graph.sources[sourceId];
      if (!source.title || !source.url) throw new Error(`broken source ${sourceId}`);
      return { id: sourceId, title: source.title, url: source.url };
    });
    return { id, note: entry.note, excerpt, sources };
  });
}

function canonical(dir) {
  return fs.realpathSync(dir);
}

function withoutLiveInboxLink(noteText) {
  return noteText.replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'приём вебхуков через inbox');
}

function inboxLinks(markdown) {
  return parseMarkdown(markdown).links.filter(
    (link) => link.kind === 'link' && link.dest === '../patterns/webhook-inbox.md',
  );
}

test('real corpus and relocated copy pass', (t) => {
  const real = runCli({ root: skillRoot });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(real.stdout.trim(), `OK ${canonical(skillRoot)}`);
  const copy = withCopy(t);
  const relocated = runCli({ root: copy, cwd: os.tmpdir() });
  assert.equal(relocated.status, 0, relocated.stderr);
  assert.equal(relocated.stdout.trim(), `OK ${canonical(copy)}`);
  const damaged = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace('name: architecture-patterns', 'name: broken-skill'));
  });
  const viaEnv = runCli({ env: { ARCHITECTURE_PATTERNS_ROOT: damaged }, cwd: os.tmpdir() });
  assert.equal(viaEnv.status, 1, viaEnv.stderr);
  assert.match(viaEnv.stderr, /SKILL SKILL\.md: name/);
});

test('default root ignores cwd and bad env loses to --root', (t) => {
  if (isDefault) {
    const fromTmp = runCli({ cwd: os.tmpdir() });
    assert.equal(fromTmp.status, 0, fromTmp.stderr);
    assert.equal(fromTmp.stdout.trim(), `OK ${canonical(expectedDefaultRoot)}`);
    const compat = runCli({ args: ['--root', '.'] });
    assert.equal(compat.status, 0, compat.stderr);
    assert.equal(compat.stdout.trim(), `OK ${canonical(repoRoot)}`);
  }
  const copy = withCopy(t);
  const prioritized = runCli({
    root: copy,
    env: { ARCHITECTURE_PATTERNS_ROOT: path.join(copy, 'missing') },
  });
  assert.equal(prioritized.status, 0, prioritized.stderr);
  assert.equal(prioritized.stdout.trim(), `OK ${canonical(copy)}`);
});

test('symlink root is accepted', (t) => {
  const copy = withCopy(t);
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-patterns-link-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const link = path.join(holder, 'root');
  fs.symlinkSync(copy, link);
  const result = runCli({ root: link });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `OK ${canonical(copy)}`);
  const copied = copyPublicCorpus(t, link);
  const copiedResult = runCli({ root: copied });
  assert.equal(copiedResult.status, 0, copiedResult.stderr);
});

test('launching through a symlink still runs the CLI', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync(repoRoot, path.join(dir, 'skill'), 'dir');
  fs.symlinkSync(cliPath, path.join(dir, 'validator.mjs'), 'file');
  fs.mkdirSync(path.join(dir, 'empty'));

  const damaged = runCli({ entry: 'skill/validators/check.mjs', cwd: dir, args: ['--root=empty'] });
  assert.equal(damaged.status, 1, damaged.stderr);
  assert.match(damaged.stderr, /SKILL SKILL\.md: file/);
  const invalid = runCli({ entry: 'validator.mjs', cwd: dir, args: ['--unknown'] });
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /LAUNCH --unknown/);
  if (isDefault) {
    const viaRepoLink = runCli({ entry: 'skill/validators/check.mjs', cwd: dir });
    assert.equal(viaRepoLink.status, 0, viaRepoLink.stderr);
    assert.equal(viaRepoLink.stdout.trim(), `OK ${canonical(expectedDefaultRoot)}`);
    const viaFileLink = runCli({ entry: 'validator.mjs', cwd: dir });
    assert.equal(viaFileLink.status, 0, viaFileLink.stderr);
    assert.equal(viaFileLink.stdout.trim(), `OK ${canonical(expectedDefaultRoot)}`);
  }
});

test('inaccessible roots are launch errors for both --root and env', (t) => {
  if (process.platform === 'win32' || process.getuid() === 0) {
    return t.skip('requires POSIX directory permissions enforced for an unprivileged user');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-inaccessible-'));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmdirSync(dir);
  });
  for (const mode of [0o000, 0o400, 0o100]) {
    fs.chmodSync(dir, mode);
    for (const options of [{ root: dir }, { env: { ARCHITECTURE_PATTERNS_ROOT: dir } }]) {
      const result = runCli(options);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /^LAUNCH .*корень недоступен/);
    }
  }
});

test('launch errors use exit 2', (t) => {
  const missing = runCli({ root: path.join(os.tmpdir(), 'no-such-architecture-patterns-root') });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /LAUNCH/);

  const empty = runCli({ args: ['--root', ''] });
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /LAUNCH/);

  const fileRoot = withCopy(t);
  const asFile = runCli({ root: path.join(fileRoot, 'SKILL.md') });
  assert.equal(asFile.status, 2);
  assert.match(asFile.stderr, /LAUNCH/);

  const emptyEnv = runCli({ env: { ARCHITECTURE_PATTERNS_ROOT: '' } });
  assert.equal(emptyEnv.status, 2);
  assert.match(emptyEnv.stderr, /LAUNCH/);

  const unknown = runCli({ args: ['--json'] });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument|--json/);

  const missingValue = runCli({ args: ['--root'] });
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /LAUNCH --root/);
});

test('empty existing directory is a catalog error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-patterns-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = runCli({ root: dir });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /SKILL\.md/);
});

test('SKILL contract failures and wording flexibility', (t) => {
  const badName = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace('name: architecture-patterns', 'name: other-skill'));
  });
  const nameResult = runCli({ root: badName });
  assert.equal(nameResult.status, 1);
  assert.match(nameResult.stderr, /SKILL SKILL\.md: name/);

  const emptyDesc = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace(/^description:.*$/m, 'description: ""'));
  });
  const emptyDescResult = runCli({ root: emptyDesc });
  assert.equal(emptyDescResult.status, 1);
  assert.match(emptyDescResult.stderr, /SKILL SKILL\.md: description/);

  const hidden = withCopy(t, (dir) => {
    write(
      path.join(dir, 'SKILL.md'),
      `---\nname: architecture-patterns\ndescription: kept\n---\n\n\`\`\`\nREADME.md references/graph.json references/primary-sources.md\n\`\`\`\n`,
    );
  });
  const hiddenResult = runCli({ root: hidden });
  assert.equal(hiddenResult.status, 1);
  assert.match(hiddenResult.stderr, /README\.md|graph\.json|primary-sources/);

  const flexible = withCopy(t, (dir) => {
    write(
      path.join(dir, 'SKILL.md'),
      `---\r\nname: architecture-patterns\r\ndescription: "Reworded skill"\r\n---\r\n\r\nSee \`README.md\`, [graph](references/graph.json) and references/primary-sources.md.\r\n`,
    );
  });
  const flexibleResult = runCli({ root: flexible });
  assert.equal(flexibleResult.status, 0, flexibleResult.stderr);
});

test('graph structure and prototype keys', (t) => {
  const broken = withCopy(t, (dir) => write(path.join(dir, 'references', 'graph.json'), '{'));
  const brokenResult = runCli({ root: broken });
  assert.equal(brokenResult.status, 1);
  assert.match(brokenResult.stderr, /GRAPH references\/graph\.json: json/);
  assert.doesNotMatch(brokenResult.stderr, /SyntaxError|at /);

  const proto = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.related = ['toString'];
    saveGraph(dir, graph);
  });
  const protoResult = runCli({ root: proto });
  assert.equal(protoResult.status, 1);
  assert.match(protoResult.stderr, /GRAPH references\/graph\.json: toString/);

  const headingOnly = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'notes', 'delivery.md'), '# Only heading\n');
  });
  const headingResult = runCli({ root: headingOnly });
  assert.equal(headingResult.status, 1);
  assert.match(headingResult.stderr, /GRAPH references\/notes\/delivery\.md: delivery/);

  const emptySources = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.sources = [];
    saveGraph(dir, graph);
  });
  const emptySourcesResult = runCli({ root: emptySources });
  assert.equal(emptySourcesResult.status, 1);
  assert.match(emptySourcesResult.stderr, /GRAPH references\/graph\.json: delivery\.sources/);
  assert.throws(() => consumerQuery(emptySources, 'delivery'), /empty sources delivery/);

  const invalidTitle = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.sources.outbox.title = {};
    saveGraph(dir, graph);
  });
  assert.match(runCli({ root: invalidTitle }).stderr, /GRAPH references\/graph\.json: outbox\.title/);

  const absNote = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.note = path.join(dir, 'references', 'notes', 'delivery.md');
    saveGraph(dir, graph);
  });
  const absResult = runCli({ root: absNote });
  assert.equal(absResult.status, 1);
  assert.match(absResult.stderr, /GRAPH references\/graph\.json: delivery\.note/);
});

test('removing delivery to http keeps a valid catalog', (t) => {
  const copy = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    assert.ok(graph.topics.delivery.related.includes('http'));
    graph.topics.delivery.related = graph.topics.delivery.related.filter((id) => id !== 'http');
    saveGraph(dir, graph);
  });
  const result = runCli({ root: copy });
  assert.equal(result.status, 0, result.stderr);
  const query = consumerQuery(copy, 'delivery');
  assert.ok(query.some((item) => item.id === 'delivery'));
  assert.ok(!query.some((item) => item.id === 'http'));
});

test('navigation and reachability', (t) => {
  const brokenLink = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[missing](references/notes/no-such.md)\n`);
  });
  const brokenLinkResult = runCli({ root: brokenLink });
  assert.equal(brokenLinkResult.status, 1);
  assert.match(brokenLinkResult.stderr, /LINK README\.md: references\/notes\/no-such\.md/);

  const absLink = withCopy(t, (dir) => {
    const abs = path.join(dir, 'references', 'notes', 'delivery.md');
    write(path.join(dir, 'README.md'), read(path.join(dir, 'README.md')).replace('references/notes/delivery.md', abs));
  });
  const absLinkResult = runCli({ root: absLink });
  assert.equal(absLinkResult.status, 1);
  assert.match(absLinkResult.stderr, /LINK README\.md:.*абсолютный локальный путь/);

  const escaped = withCopy(t, (dir) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-skill-'));
    t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outside = path.join(outsideDir, 'outside.md');
    write(outside, '# outside\n');
    fs.symlinkSync(outside, path.join(dir, 'references', 'notes', 'escape.md'));
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[escape](references/notes/escape.md)\n`);
  });
  const escapedResult = runCli({ root: escaped });
  assert.equal(escapedResult.status, 1);
  assert.match(escapedResult.stderr, /LINK README\.md: references\/notes\/escape\.md.*симлинк выходит за корень/);

  const uncovered = withCopy(t, (dir) => {
    write(
      path.join(dir, 'README.md'),
      read(path.join(dir, 'README.md')).replace('[Повтор POST или вебхука](references/notes/duplicate-integrations.md)', 'Повтор POST или вебхука'),
    );
  });
  const uncoveredResult = runCli({ root: uncovered });
  assert.equal(uncoveredResult.status, 1);
  assert.match(uncoveredResult.stderr, /NAV references\/notes\/duplicate-integrations\.md/);

  const orphan = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'patterns', 'orphan-pattern.md'), '# Orphan\n\nText.\n\n[Example](https://example.com/pattern)\n');
  });
  const orphanResult = runCli({ root: orphan });
  assert.equal(orphanResult.status, 1);
  assert.match(orphanResult.stderr, /NAV references\/patterns\/orphan-pattern\.md/);

  const imageOnly = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, read(note).replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', '![inbox](../patterns/webhook-inbox.md)'));
    const delivery = path.join(dir, 'references', 'notes', 'delivery.md');
    write(delivery, read(delivery).replace('[приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'inbox'));
  });
  const imageOnlyResult = runCli({ root: imageOnly });
  assert.equal(imageOnlyResult.status, 1);
  assert.match(imageOnlyResult.stderr, /NAV references\/patterns\/webhook-inbox\.md/);
  assert.match(imageOnlyResult.stderr, /WEBHOOK references\/notes\/duplicate-integrations\.md/);

  const dotted = withCopy(t, (dir) => {
    write(path.join(dir, '..extra.md'), 'Extra');
    fs.appendFileSync(path.join(dir, 'README.md'), '\n[extra](..extra.md)\n');
  });
  const dottedResult = runCli({ root: dotted });
  assert.equal(dottedResult.status, 0, dottedResult.stderr);

  const anchors = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[top](#architecture-patterns)\n`);
  });
  const anchorsResult = runCli({ root: anchors });
  assert.equal(anchorsResult.status, 0, anchorsResult.stderr);

  const coded = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\`\`\`md\n[broken](does-not-exist.md)\n\`\`\`\n`);
  });
  const codedResult = runCli({ root: coded });
  assert.equal(codedResult.status, 0, codedResult.stderr);
});

test('webhook route damages are independent of the delivery path', (t) => {
  const unlinked = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    const before = read(note);
    write(note, withoutLiveInboxLink(before));
    assert.notEqual(read(note), before);
    assert.match(read(path.join(dir, 'references', 'notes', 'delivery.md')), /webhook-inbox\.md/);
  });
  const unlinkedResult = runCli({ root: unlinked });
  assert.equal(unlinkedResult.status, 1);
  assert.match(unlinkedResult.stderr, /WEBHOOK references\/notes\/duplicate-integrations\.md: webhook-inbox\.md/);

  const emptyConstraint = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `# Inbox Limits\n\nText.\n\n## Ограничения\n\n## Источники\n\n- [Stripe](${url})\n`,
    );
  });
  const emptyConstraintResult = runCli({ root: emptyConstraint });
  assert.equal(emptyConstraintResult.status, 1);
  assert.match(emptyConstraintResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: constraint/);
  assert.doesNotMatch(emptyConstraintResult.stderr, /первоисточник/);

  const fencedConstraint = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `# Inbox\n\nText.\n\n\`\`\`\n## Ограничения\n\nHidden.\n\`\`\`\n\n## Источники\n\n- [Stripe](${url})\n`,
    );
  });
  const fencedConstraintResult = runCli({ root: fencedConstraint });
  assert.equal(fencedConstraintResult.status, 1);
  assert.match(fencedConstraintResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: constraint/);
  assert.doesNotMatch(fencedConstraintResult.stderr, /первоисточник/);

  const fragment = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    const url = graph.sources['webhook-inbox'].url;
    graph.sources['webhook-inbox'].url = url.includes('#') ? url.slice(0, url.indexOf('#')) : `${url}#mismatch`;
    saveGraph(dir, graph);
  });
  const fragmentResult = runCli({ root: fragment });
  assert.equal(fragmentResult.status, 1);
  assert.match(fragmentResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: webhook-inbox/);
  assert.doesNotMatch(fragmentResult.stderr, /constraint/);

  const onlyFragmentInPattern = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    const url = webhookSourceUrl(dir);
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const before = read(file);
    const updated = before.replace(new RegExp(`\\(${escaped}\\)`, 'g'), `(${url}#handle-duplicate-events)`);
    assert.notEqual(updated, before);
    write(file, updated);
  });
  const onlyFragmentResult = runCli({ root: onlyFragmentInPattern });
  assert.equal(onlyFragmentResult.status, 1);
  assert.match(onlyFragmentResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: webhook-inbox/);
  assert.doesNotMatch(onlyFragmentResult.stderr, /constraint|NAV/);

  const reworded = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    const before = read(file);
    write(
      file,
      before.replace('## Ограничения', '## Caveats and limits').replace('Поставщик может прислать семантический дубль', 'Vendor may send a semantic duplicate'),
    );
    assert.notEqual(read(file), before);
  });
  const rewordedResult = runCli({ root: reworded });
  assert.equal(rewordedResult.status, 0, rewordedResult.stderr);
});

test('full-prepare consumer query works on real data and fails on damaged copies', (t) => {
  const graph = loadGraph(skillRoot);
  const copy = withCopy(t);
  for (const topicId of Object.keys(graph.topics)) {
    const rows = consumerQuery(skillRoot, topicId);
    assert.ok(rows.length >= 1);
    assert.deepEqual(rows.map((item) => item.id), [topicId, ...graph.topics[topicId].related]);
    for (const item of rows) {
      assert.ok(item.excerpt.length > 0);
      assert.ok(item.sources.length > 0);
      for (const source of item.sources) assert.match(source.url, /^https?:\/\//i);
    }
    assert.deepEqual(consumerQuery(copy, topicId), rows);
  }
  const nav = parseMarkdown(read(path.join(skillRoot, 'references', 'patterns', 'webhook-inbox.md')))
    .links.filter((link) => link.kind === 'link')
    .map((link) => link.dest);
  assert.ok(nav.includes(webhookSourceUrl(skillRoot)));
  assert.ok(nav.includes(STRIPE_DUP));

  const missingCard = withCopy(t);
  fs.unlinkSync(safeNotePath(missingCard, graph.topics.delivery.note));
  assert.throws(() => consumerQuery(missingCard, 'delivery'), { code: 'ENOENT' });

  const badSource = withCopy(t);
  const damagedGraph = loadGraph(badSource);
  const sourceId = damagedGraph.topics.delivery.sources[0];
  damagedGraph.sources[sourceId].title = '';
  saveGraph(badSource, damagedGraph);
  assert.throws(() => consumerQuery(badSource, 'delivery'), /broken source/);
  const badSourceResult = runCli({ root: badSource });
  assert.equal(badSourceResult.status, 1);
  assert.ok(badSourceResult.stderr.includes(`GRAPH references/graph.json: ${sourceId}.title`));

  const badNeighbor = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.related = ['missing-topic'];
    saveGraph(dir, graph);
  });
  const badNeighborResult = runCli({ root: badNeighbor });
  assert.equal(badNeighborResult.status, 1);
  assert.match(badNeighborResult.stderr, /missing-topic/);
  assert.throws(() => consumerQuery(badNeighbor, 'delivery'));

  const emptyExcerpt = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'notes', 'http.md'), '# HTTP\n');
  });
  const emptyExcerptResult = runCli({ root: emptyExcerpt });
  assert.equal(emptyExcerptResult.status, 1);
  assert.match(emptyExcerptResult.stderr, /GRAPH references\/notes\/http\.md: http/);
  assert.throws(() => consumerQuery(emptyExcerpt, 'delivery'));
});

test('missing mentioned SKILL file and unknown source fail', (t) => {
  const missingSources = withCopy(t, (dir) => {
    fs.unlinkSync(path.join(dir, 'references', 'primary-sources.md'));
    write(path.join(dir, 'README.md'), read(path.join(dir, 'README.md')).replace('[первоисточник](references/primary-sources.md)', 'первоисточник'));
  });
  const missingResult = runCli({ root: missingSources });
  assert.equal(missingResult.status, 1);
  assert.equal(missingResult.stderr.match(/SKILL SKILL\.md: references\/primary-sources\.md/g)?.length, 1);

  const unknownSource = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.sources = ['no-such-source'];
    saveGraph(dir, graph);
  });
  const sourceResult = runCli({ root: unknownSource });
  assert.equal(sourceResult.status, 1);
  assert.match(sourceResult.stderr, /GRAPH references\/graph\.json: no-such-source/);
  assert.throws(() => consumerQuery(unknownSource, 'delivery'), /unresolved source no-such-source/);

  const imageSource = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    const url = webhookSourceUrl(dir);
    const before = read(file);
    const nav = parseMarkdown(before).links.filter((link) => link.kind === 'link').map((link) => link.dest);
    const withOther = nav.some((dest) => dest !== url && /^https?:\/\//i.test(dest))
      ? before
      : `${before}\n- [Other](https://example.com/other-source)\n`;
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    write(file, withOther.replace(new RegExp(`\\[([^\\]]+)\\]\\(${escaped}\\)`, 'g'), `![$1](${url})`));
    assert.notEqual(read(file), before);
  });
  const imageSourceResult = runCli({ root: imageSource });
  assert.equal(imageSourceResult.status, 1);
  assert.match(imageSourceResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: webhook-inbox/);
  assert.doesNotMatch(imageSourceResult.stderr, /constraint|NAV/);
});

test('wording, counts and a newly linked pattern stay valid', (t) => {
  const copy = withCopy(t, (dir) => {
    const readme = path.join(dir, 'README.md');
    write(readme, read(readme).replace('Повтор POST или вебхука', 'Повторная доставка вебхука'));
    write(path.join(dir, 'references', 'patterns', 'example-extra.md'), '# Extra\n\nAdded pattern.\n\n[Docs](https://example.com/extra)\n');
    const note = path.join(dir, 'references', 'notes', 'observability.md');
    write(note, `${read(note)}\n- Extra — [Example extra](../patterns/example-extra.md).\n`);
  });
  const result = runCli({ root: copy });
  assert.equal(result.status, 0, result.stderr);
});

test('review regressions: fifo, comments, shortcuts, nested patterns, urls, yaml', (t) => {
  const fifoCopy = withCopy(t);
  const mkfifo = spawnSync('mkfifo', [path.join(fifoCopy, 'references', 'stalled.md')], { encoding: 'utf8' });
  assert.equal(mkfifo.status, 0, mkfifo.stderr);
  const started = Date.now();
  const fifoResult = spawnSync(process.execPath, [cliPath, '--root', fifoCopy], {
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(fifoResult.error, undefined, fifoResult.error && fifoResult.error.message);
  assert.ok(Date.now() - started < 3000);
  assert.equal(fifoResult.status, 0, fifoResult.stderr);

  const commented = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    const before = read(file);
    const start = before.indexOf('## Ограничения');
    assert.ok(start >= 0);
    const rest = before.slice(start);
    const nextHeading = rest.search(/\n## /);
    const section = nextHeading >= 0 ? rest.slice(0, nextHeading) : rest;
    const after = nextHeading >= 0 ? rest.slice(nextHeading) : '';
    write(file, `${before.slice(0, start)}<!--\n${section}-->\n${after}`);
    assert.notEqual(read(file), before);
  });
  const commentedResult = runCli({ root: commented });
  assert.equal(commentedResult.status, 1);
  assert.match(commentedResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: constraint/);
  assert.doesNotMatch(commentedResult.stderr, /первоисточник/);

  const shortcut = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[missing file]\n\n[missing file]: does-not-exist.md\n`);
  });
  const shortcutResult = runCli({ root: shortcut });
  assert.equal(shortcutResult.status, 1);
  assert.match(shortcutResult.stderr, /LINK README\.md: does-not-exist\.md/);

  const escaped = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\\[example](does-not-exist.md)\n`);
  });
  const escapedResult = runCli({ root: escaped });
  assert.equal(escapedResult.status, 0, escapedResult.stderr);

  const nested = withCopy(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'references', 'patterns', 'sub'));
    write(path.join(dir, 'references', 'patterns', 'sub', 'nested.md'), '# Nested\n\nText.\n\n[Docs](https://example.com/nested)\n');
    const inbox = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    write(inbox, `${read(inbox)}\n[nested](sub/nested.md)\n`);
  });
  const nestedResult = runCli({ root: nested });
  assert.equal(nestedResult.status, 1);
  assert.match(nestedResult.stderr, /NAV references\/patterns\/sub\/nested\.md/);

  const noslash = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'transactional-outbox.md');
    write(file, read(file).replace('https://microservices.io/patterns/data/transactional-outbox.html', 'https:microservices.io/patterns/data/transactional-outbox.html'));
  });
  const noslashResult = runCli({ root: noslash });
  assert.equal(noslashResult.status, 1);
  assert.match(noslashResult.stderr, /URL references\/patterns\/transactional-outbox\.md/);

  const badYaml = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace(/^description:.*$/m, 'description: ['));
  });
  const yamlResult = runCli({ root: badYaml });
  assert.equal(yamlResult.status, 1);
  assert.match(yamlResult.stderr, /SKILL SKILL\.md: frontmatter/);

  const quoted = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace(/^description:.*$/m, 'description: "[Guide] Architecture patterns"'));
  });
  const quotedResult = runCli({ root: quoted });
  assert.equal(quotedResult.status, 0, quotedResult.stderr);

  const unusedDef = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n[inbox]: ../patterns/webhook-inbox.md\n`);
  });
  const unusedDefResult = runCli({ root: unusedDef });
  assert.equal(unusedDefResult.status, 1);
  assert.match(unusedDefResult.stderr, /WEBHOOK references\/notes\/duplicate-integrations\.md: webhook-inbox\.md/);
  assert.doesNotMatch(unusedDefResult.stderr, /LINK/);

  const titledDef = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(
      note,
      `${withoutLiveInboxLink(read(note))}\n[inbox]: ../patterns/transactional-outbox.md\n  "see [Приём вебхуков через inbox](../patterns/webhook-inbox.md)"\n`,
    );
  });
  const titledDefResult = runCli({ root: titledDef });
  assert.equal(titledDefResult.status, 1);
  assert.match(titledDefResult.stderr, /WEBHOOK references\/notes\/duplicate-integrations\.md: webhook-inbox\.md/);
  assert.doesNotMatch(titledDefResult.stderr, /LINK/);

  const continuedTitles = [
    {
      name: 'indented multiline title',
      markdown: '  [inbox]: ../patterns/transactional-outbox.md "see\n  [Приём](../patterns/webhook-inbox.md)"\n',
    },
    {
      name: 'unindented continuation title',
      markdown: '[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n',
    },
  ];
  for (const variant of continuedTitles) {
    assert.equal(inboxLinks(variant.markdown).length, 0, variant.name);
    const damaged = withCopy(t, (dir) => {
      const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
      write(note, `${withoutLiveInboxLink(read(note))}\n${variant.markdown}`);
    });
    const damagedResult = runCli({ root: damaged });
    assert.equal(damagedResult.status, 1, variant.name);
    assert.match(damagedResult.stderr, /WEBHOOK/, variant.name);
    assert.doesNotMatch(damagedResult.stderr, /LINK/, variant.name);
  }

  const realBesideUnused = '[Приём вебхуков через inbox](../patterns/webhook-inbox.md)\n\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(realBesideUnused).length, 1);
  const realLinks = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${read(note)}\n\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n`);
  });
  const realLinksResult = runCli({ root: realLinks });
  assert.equal(realLinksResult.status, 0, realLinksResult.stderr);

  const dbl = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\\\\[example](does-not-exist.md)\n`);
  });
  const dblResult = runCli({ root: dbl });
  assert.equal(dblResult.status, 1);
  assert.match(dblResult.stderr, /LINK README\.md: does-not-exist\.md/);

  const notesEscape = withCopy(t, (dir) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-patterns-notes-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.cpSync(path.join(dir, 'references', 'notes'), path.join(outside, 'notes'), { recursive: true });
    fs.rmSync(path.join(dir, 'references', 'notes'), { recursive: true, force: true });
    fs.symlinkSync(path.join(outside, 'notes'), path.join(dir, 'references', 'notes'));
  });
  const escapeResult = runCli({ root: notesEscape });
  assert.equal(escapeResult.status, 1);
  assert.match(escapeResult.stderr, /notes|симлинк|корень/);
});

test('CRLF definition title does not count as a webhook link', (t) => {
  const markdown = '  [inbox]: ../patterns/transactional-outbox.md "see\r\n  [Приём](../patterns/webhook-inbox.md)"\r\n';
  assert.equal(inboxLinks(markdown).length, 0);
  const damaged = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n${markdown}`);
  });
  const result = runCli({ root: damaged });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WEBHOOK/);
  assert.doesNotMatch(result.stderr, /LINK/);
});

test('CR definition title does not count as a webhook link', (t) => {
  const markdown = '  [inbox]: ../patterns/transactional-outbox.md "see\r  [Приём](../patterns/webhook-inbox.md)"\r';
  assert.equal(inboxLinks(markdown).length, 0);
  const damaged = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n${markdown}`);
  });
  const result = runCli({ root: damaged });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WEBHOOK/);
  assert.doesNotMatch(result.stderr, /LINK/);
});

test('destination on the line after the label does not leak a title link', (t) => {
  const markdown = '[inbox]:\n../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(markdown).length, 0);
  const damaged = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n${markdown}`);
  });
  const result = runCli({ root: damaged });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WEBHOOK/);
  assert.doesNotMatch(result.stderr, /LINK/);
});

test('paragraph continuation keeps a visible inbox link', (t) => {
  const markdown = 'see the unused title\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(markdown).length, 1);
  const kept = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n${markdown}`);
  });
  const keptResult = runCli({ root: kept });
  assert.equal(keptResult.status, 0, keptResult.stderr);

  const paragraphLink = 'See [Приём](../patterns/webhook-inbox.md) here\n[inbox]: ../patterns/transactional-outbox.md\n';
  assert.equal(inboxLinks(paragraphLink).length, 1);
});

test('definition block boundaries keep real links and skip unused titles', (t) => {
  const headingThenDef = '## Extra\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(headingThenDef).length, 0);

  const twoDefs = '[other]: ../patterns/transactional-outbox.md\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(twoDefs).length, 0);

  const blankAfterColon = '[inbox]:\n\n../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(blankAfterColon).length, 1);

  const headingDamaged = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n${headingThenDef}`);
  });
  const headingResult = runCli({ root: headingDamaged });
  assert.equal(headingResult.status, 1);
  assert.match(headingResult.stderr, /WEBHOOK/);
  assert.doesNotMatch(headingResult.stderr, /LINK/);

  const liveWithCrlf = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${read(note)}\n\n  [inbox]: ../patterns/transactional-outbox.md "see\r\n  [Приём](../patterns/webhook-inbox.md)"\r\n`);
  });
  const liveResult = runCli({ root: liveWithCrlf });
  assert.equal(liveResult.status, 0, liveResult.stderr);
});

test('independent damages are all reported and original corpus stays intact', (t) => {
  const before = read(path.join(skillRoot, 'SKILL.md'));
  const copy = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace('name: architecture-patterns', 'name: broken-skill'));
    write(path.join(dir, 'references', 'graph.json'), '{');
  });
  const result = runCli({ root: copy });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SKILL/);
  assert.match(result.stderr, /GRAPH/);
  assert.equal(read(path.join(skillRoot, 'SKILL.md')), before);
  const again = runCli({ root: skillRoot });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout.trim(), `OK ${canonical(skillRoot)}`);
});

test('CommonMark block boundaries: thematic breaks, Setext, and ATX before definitions', (t) => {
  const prefixes = [
    ['thematic ***', '***\n'],
    ['thematic ---', '---\n'],
    ['Setext ===', 'Section\n===\n'],
    ['Setext ---', 'Section\n---\n'],
    ['ATX ##', '## Section\n'],
  ];

  for (const [label, prefix] of prefixes) {
    const realRef = `${prefix}[inbox]: ../patterns/webhook-inbox.md\n\n[inbox]\n`;
    assert.equal(inboxLinks(realRef).length, 1, `real ref after ${label}`);

    const unusedFakeTitle = `${prefix}[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n`;
    assert.equal(inboxLinks(unusedFakeTitle).length, 0, `unused title after ${label}`);
  }

  const validAfterSetextAndRule = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n\n***\n[inbox]: ../patterns/webhook-inbox.md\n\n[inbox]\n`);
  });
  const validResult = runCli({ root: validAfterSetextAndRule });
  assert.equal(validResult.status, 0, validResult.stderr);

  const fakeAfterSetext = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(
      note,
      `${withoutLiveInboxLink(read(note))}\n\nExtra\n---\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n`,
    );
  });
  const fakeResult = runCli({ root: fakeAfterSetext });
  assert.equal(fakeResult.status, 1);
  assert.match(fakeResult.stderr, /WEBHOOK references\/notes\/duplicate-integrations\.md: webhook-inbox\.md/);
  assert.doesNotMatch(fakeResult.stderr, /LINK/);
});

test('CommonMark duplicate labels, full/collapsed/shortcut links and images', (t) => {
  const dupFirstWins = '[inbox]: ../patterns/transactional-outbox.md\n[inbox]: ../patterns/webhook-inbox.md\n\n[inbox]\n';
  assert.deepEqual(parseMarkdown(dupFirstWins).links, [{ kind: 'link', dest: '../patterns/transactional-outbox.md' }]);

  const dupWebhookFirst = '[inbox]: ../patterns/webhook-inbox.md\n[inbox]: ../patterns/transactional-outbox.md\n\n[inbox]\n';
  assert.deepEqual(parseMarkdown(dupWebhookFirst).links, [{ kind: 'link', dest: '../patterns/webhook-inbox.md' }]);

  const forms = [
    '[a]: one.md',
    '[b]: two.md',
    '[c]: three.md',
    '',
    '[full][a] [b][] [c] ![ifull][a] ![b][] ![c]',
  ].join('\n');
  assert.deepEqual(parseMarkdown(forms).links, [
    { kind: 'link', dest: 'one.md' },
    { kind: 'link', dest: 'two.md' },
    { kind: 'link', dest: 'three.md' },
    { kind: 'image', dest: 'one.md' },
    { kind: 'image', dest: 'two.md' },
    { kind: 'image', dest: 'three.md' },
  ]);

  const dupBlocksWebhook = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n\n${dupFirstWins}`);
  });
  const dupResult = runCli({ root: dupBlocksWebhook });
  assert.equal(dupResult.status, 1);
  assert.match(dupResult.stderr, /WEBHOOK references\/notes\/duplicate-integrations\.md: webhook-inbox\.md/);
  assert.doesNotMatch(dupResult.stderr, /LINK/);

  const brokenShortcutImage = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\n![missing-diagram]\n\n[missing-diagram]: assets/missing.png\n`);
  });
  const imgResult = runCli({ root: brokenShortcutImage });
  assert.equal(imgResult.status, 1);
  assert.match(imgResult.stderr, /LINK README\.md: assets\/missing\.png/);
});

test('code spans, longer closing fences, and HTML comments are excluded from links and prose', (t) => {
  const sample = [
    'Inline double backticks: `` [bad1](missing1.md) ``.',
    'Multiline code span: `line1',
    '[bad2](missing2.md)`.',
    'Inline comment: before <!-- [bad3](missing3.md) --> after.',
    '',
    '```sh',
    '[bad4](missing4.md)',
    '````',
    '',
    '<!--',
    '[bad5](missing5.md)',
    '',
    '## Ограничения',
    'Hidden',
    '-->',
    '',
    '[real](../patterns/webhook-inbox.md)',
  ].join('\n');

  const doc = parseMarkdown(sample);
  assert.deepEqual(doc.links, [{ kind: 'link', dest: '../patterns/webhook-inbox.md' }]);
  assert.equal(doc.headings.length, 0);

  const commentedHeadingDoc = parseMarkdown('## <!-- Ограничения --> Источники\n\nТекст.\n');
  assert.equal(commentedHeadingDoc.headings.length, 1);
  assert.equal(commentedHeadingDoc.headings[0].title, 'Источники');

  const readmeSafe = withCopy(t, (dir) => {
    write(
      path.join(dir, 'README.md'),
      `${read(path.join(dir, 'README.md'))}\n\n\`\` [bad1](missing1.md) \`\`\n\n\`line1\n[bad2](missing2.md)\`\n\n\`\`\`sh\n[bad3](missing3.md)\n\`\`\`\`\n\n<!-- [bad4](missing4.md) -->\n`,
    );
  });
  const safeResult = runCli({ root: readmeSafe });
  assert.equal(safeResult.status, 0, safeResult.stderr);
});

test('constraint section rejects shell code block only and honors heading depth regardless of source', (t) => {
  const shellOnlyDoc = parseMarkdown(
    '# Inbox\n\nText.\n\n## Ограничения\n\n```sh\n# comment\necho hi\n```\n\n## Источники\n\n- [Stripe](https://docs.stripe.com/webhooks)\n',
  );
  const constraintHeading = shellOnlyDoc.headings.find((h) => /огранич/i.test(h.title));
  assert.ok(constraintHeading);
  assert.equal(constraintHeading.proseText, '');

  const subheadingOnlyDoc = parseMarkdown('## Ограничения\n\n### Детали\n\n## Источники\n\nТекст.\n');
  assert.equal(subheadingOnlyDoc.headings[0].proseText, '');

  const subheadingWithProseDoc = parseMarkdown('## Ограничения\n\n### Детали\n\nТекст ограничения.\n\n## Источники\n');
  assert.equal(subheadingWithProseDoc.headings[0].proseText, 'Текст ограничения.');

  const shellOnly = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `# Inbox\n\nText.\n\n## Ограничения\n\n\`\`\`sh\n# comment\necho hi\n\`\`\`\n\n## Источники\n\n- [Stripe](${url})\n`,
    );
  });
  const shellOnlyResult = runCli({ root: shellOnly });
  assert.equal(shellOnlyResult.status, 1);
  assert.match(shellOnlyResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: constraint/);
  assert.doesNotMatch(shellOnlyResult.stderr, /первоисточник/);

  const shellThenProse = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `# Inbox\n\nText.\n\n## Ограничения\n\n\`\`\`sh\n# comment\necho hi\n\`\`\`\n\nХраните историю дедупликации на окно повторов.\n\n## Источники\n\n- [Stripe](${url})\n`,
    );
  });
  const shellThenProseResult = runCli({ root: shellThenProse });
  assert.equal(shellThenProseResult.status, 0, shellThenProseResult.stderr);

  const higherHeadingStopsSection = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `# Inbox\n\nText.\n\n### Ограничения\n\n## Источники\n\nПрочий текст.\n\n- [Stripe](${url})\n`,
    );
  });
  const higherHeadingResult = runCli({ root: higherHeadingStopsSection });
  assert.equal(higherHeadingResult.status, 1);
  assert.match(higherHeadingResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: constraint/);
  assert.doesNotMatch(higherHeadingResult.stderr, /первоисточник/);

  const inlineCodeOnlyConstraint = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `# Inbox\n\nText.\n\n## Ограничения\n\n\`only inline code\`\n\n## Источники\n\n- [Stripe](${url})\n`,
    );
  });
  const inlineCodeResult = runCli({ root: inlineCodeOnlyConstraint });
  assert.equal(inlineCodeResult.status, 1);
  assert.match(inlineCodeResult.stderr, /WEBHOOK references\/patterns\/webhook-inbox\.md: constraint/);
  assert.doesNotMatch(inlineCodeResult.stderr, /первоисточник/);

  const setextConstraint = withCopy(t, (dir) => {
    const url = webhookSourceUrl(dir);
    write(
      path.join(dir, 'references', 'patterns', 'webhook-inbox.md'),
      `Inbox\n=====\n\nText.\n\nОграничения\n---\n\nОкно дедупликации ограничено сроком хранения.\n\nИсточники\n---\n\n- [Stripe](${url})\n`,
    );
  });
  const setextResult = runCli({ root: setextConstraint });
  assert.equal(setextResult.status, 0, setextResult.stderr);
});

test('YAML separation, disallowed URI schemes, empty links, and node_modules isolation', (t) => {
  const pointersOnlyInYaml = withCopy(t, (dir) => {
    write(
      path.join(dir, 'SKILL.md'),
      `---\nname: architecture-patterns\ndescription: "README.md references/graph.json references/primary-sources.md"\n---\n\nOnly generic instructions.\n`,
    );
  });
  const yamlPtrResult = runCli({ root: pointersOnlyInYaml });
  assert.equal(yamlPtrResult.status, 1);
  assert.match(yamlPtrResult.stderr, /SKILL SKILL\.md: README\.md/);

  const yamlLinkNotParsed = withCopy(t, (dir) => {
    const skill = read(path.join(dir, 'SKILL.md'));
    write(
      path.join(dir, 'SKILL.md'),
      skill.replace(/^description:.*$/m, 'description: "Use [docs](does-not-exist.md) as metadata"'),
    );
  });
  const yamlLinkResult = runCli({ root: yamlLinkNotParsed });
  assert.equal(yamlLinkResult.status, 0, yamlLinkResult.stderr);

  const disallowedScheme = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\n[bad](javascript:alert(1))\n`);
  });
  const schemeResult = runCli({ root: disallowedScheme });
  assert.equal(schemeResult.status, 1);
  assert.match(schemeResult.stderr, /LINK README\.md: javascript:alert\(1\).*недопустимая схема javascript/);

  const emptyLink = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\n[empty]()\n`);
  });
  const emptyLinkResult = runCli({ root: emptyLink });
  assert.equal(emptyLinkResult.status, 1);
  assert.match(emptyLinkResult.stderr, /LINK README\.md: \(\).*пустое назначение/);

  const withNodeModules = withCopy(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
    write(path.join(dir, 'node_modules', 'dep', 'README.md'), '[broken](missing-dep.md)\n');
    fs.mkdirSync(path.join(dir, 'references', 'node_modules', 'dep'), { recursive: true });
    write(path.join(dir, 'references', 'node_modules', 'dep', 'README.md'), '[broken](missing-ref-dep.md)\n');
  });
  const nmResult = runCli({ root: withNodeModules });
  assert.equal(nmResult.status, 0, nmResult.stderr);
});

test('canonical and compatible representations stay aligned', (t) => {
  if (!isDefault) return t.skip('repository layout is checked only in default mode');
  assert.deepEqual(selectedTree.entries, compatTree.entries);
  for (const { rel, type } of selectedTree.entries) {
    if (type !== 'file' || rel === 'README.md') continue;
    assert.equal(
      Buffer.compare(
        fs.readFileSync(path.join(selectedTree.real, rel)),
        fs.readFileSync(path.join(compatTree.real, rel)),
      ),
      0,
      rel,
    );
  }

  const canonicalReadme = read(path.join(selectedTree.real, 'README.md'));
  const compatibleReadme = read(path.join(compatTree.real, 'README.md'));
  const navigation = text => text.slice(text.indexOf('## 1. Карточки проблем'), text.indexOf('## Поиск через JSON'));
  assert.match(canonicalReadme, /^# Architecture Patterns/);
  assert.match(compatibleReadme, /^# KS Skills/);
  assert.ok(navigation(canonicalReadme).length > 0);
  assert.equal(navigation(compatibleReadme), navigation(canonicalReadme));

  const compatCopy = copyPublicCorpus(t, repoRoot);
  const copied = runCli({ root: compatCopy, cwd: os.tmpdir() });
  assert.equal(copied.status, 0, copied.stderr);
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-patterns-compat-link-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const link = path.join(holder, 'root');
  fs.symlinkSync(compatCopy, link);
  const linked = runCli({ root: link });
  assert.equal(linked.status, 0, linked.stderr);

  const dependent = copyPublicCorpus(t, repoRoot);
  write(
    path.join(dependent, 'README.md'),
    `${read(path.join(dependent, 'README.md'))}\n[skills](skills/architecture-patterns/README.md)\n[validators](validators/check.mjs)\n`,
  );
  const dependentResult = runCli({ root: dependent });
  assert.equal(dependentResult.status, 1);
  assert.match(dependentResult.stderr, /LINK README\.md: skills\/architecture-patterns\/README\.md|LINK README\.md: validators\/check\.mjs/);
});

test('unsafe fixture sources are rejected before read or copy', (t) => {
  const controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-control-'));
  t.after(() => fs.rmSync(controlDir, { recursive: true, force: true }));
  const control = path.join(controlDir, 'secret.md');
  write(control, 'control-target\n');

  const linked = withCopy(t, (dir) => {
    fs.unlinkSync(path.join(dir, 'references', 'notes', 'delivery.md'));
    fs.symlinkSync(control, path.join(dir, 'references', 'notes', 'delivery.md'));
  });
  assert.throws(() => copyPublicCorpus(t, linked), /symlink rejected|unsafe/);
  assert.throws(() => consumerQuery(linked, 'delivery'), /unsafe note/);
  assert.equal(read(control), 'control-target\n');

  const escapedNote = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.note = '../README.md';
    saveGraph(dir, graph);
  });
  assert.throws(() => consumerQuery(escapedNote, 'delivery'), /note outside references\/notes|invalid note/);
});

test('consumer rejects a FIFO before reading a note', (t) => {
  // A synchronous FIFO read blocks the event loop, so enforce the timeout in the parent.
  if (process.env.AP_FIFO_FIXTURE) {
    assert.throws(() => consumerQuery(process.env.AP_FIFO_FIXTURE, 'delivery'), /unsafe note/);
    return;
  }
  const copy = withCopy(t);
  const note = safeNotePath(copy, loadGraph(copy).topics.delivery.note);
  fs.unlinkSync(note);
  const fifo = spawnSync('mkfifo', [note], { encoding: 'utf8' });
  assert.equal(fifo.status, 0, fifo.stderr);
  assert.throws(() => copyPublicCorpus(t, copy), /special file rejected/);
  const child = spawnSync(process.execPath, [
    '--test-name-pattern=^consumer rejects a FIFO', fileURLToPath(import.meta.url), '--root', skillRoot,
  ], {
    env: { ...process.env, AP_FIFO_FIXTURE: copy },
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
});
