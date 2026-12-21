import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { extractLinks } from '../validators/check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'validators', 'check.mjs');
const defaultSkillRoot = process.env.ARCHITECTURE_PATTERNS_ROOT
  ? path.resolve(process.env.ARCHITECTURE_PATTERNS_ROOT)
  : repoRoot;

function copyPublicCorpus(sourceRoot = defaultSkillRoot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-patterns-'));
  for (const name of ['SKILL.md', 'README.md']) {
    fs.copyFileSync(path.join(sourceRoot, name), path.join(dir, name));
  }
  fs.cpSync(path.join(sourceRoot, 'references'), path.join(dir, 'references'), { recursive: true });
  return dir;
}

function runCli({ args = [], cwd = repoRoot, env = {}, root } = {}) {
  const childEnv = { ...process.env, ...env };
  if (!Object.hasOwn(env, 'ARCHITECTURE_PATTERNS_ROOT') && root === undefined && args.every((arg) => arg !== '--root' && !String(arg).startsWith('--root='))) {
    delete childEnv.ARCHITECTURE_PATTERNS_ROOT;
  }
  const finalArgs = [cliPath, ...args];
  if (root !== undefined) finalArgs.push('--root', root);
  return spawnSync(process.execPath, finalArgs, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
  });
}

function withCopy(t, mutate) {
  const dir = copyPublicCorpus();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (mutate) mutate(dir);
  return dir;
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function write(file, text) {
  fs.writeFileSync(file, text);
}

function loadGraph(root) {
  return JSON.parse(read(path.join(root, 'references', 'graph.json')));
}

function saveGraph(root, graph) {
  write(path.join(root, 'references', 'graph.json'), `${JSON.stringify(graph, null, 2)}\n`);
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
    const notePath = path.join(root, 'references', entry.note);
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

test('real corpus and relocated copy pass', (t) => {
  const real = runCli();
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, new RegExp(`OK ${canonical(repoRoot)}`));
  const copy = withCopy(t);
  const relocated = runCli({ root: copy, cwd: os.tmpdir() });
  assert.equal(relocated.status, 0, relocated.stderr);
  assert.match(relocated.stdout, new RegExp(`OK ${canonical(copy)}`));
  const damaged = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace('name: architecture-patterns', 'name: broken-skill'));
  });
  const viaEnv = runCli({ env: { ARCHITECTURE_PATTERNS_ROOT: damaged }, cwd: os.tmpdir() });
  assert.equal(viaEnv.status, 1, viaEnv.stderr);
  assert.match(viaEnv.stderr, /name/);
});

test('default root ignores cwd and bad env loses to --root', (t) => {
  const fromTmp = runCli({ cwd: os.tmpdir() });
  assert.equal(fromTmp.status, 0, fromTmp.stderr);
  assert.match(fromTmp.stdout, new RegExp(`OK ${canonical(repoRoot)}`));
  const copy = withCopy(t);
  const prioritized = runCli({
    root: copy,
    env: { ARCHITECTURE_PATTERNS_ROOT: path.join(copy, 'missing') },
  });
  assert.equal(prioritized.status, 0, prioritized.stderr);
  assert.match(prioritized.stdout, new RegExp(`OK ${canonical(copy)}`));
});

test('symlink root is accepted', (t) => {
  const copy = withCopy(t);
  const link = path.join(os.tmpdir(), `architecture-patterns-link-${process.pid}`);
  t.after(() => fs.rmSync(link, { force: true }));
  fs.symlinkSync(copy, link);
  const result = runCli({ root: link });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`OK ${canonical(copy)}`));
});

test('launch errors use exit 2', (t) => {
  const missing = runCli({ root: path.join(os.tmpdir(), 'no-such-architecture-patterns-root') });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /LAUNCH/);

  const empty = runCli({ args: ['--root', ''] });
  assert.equal(empty.status, 2);

  const fileRoot = withCopy(t);
  const asFile = runCli({ root: path.join(fileRoot, 'SKILL.md') });
  assert.equal(asFile.status, 2);

  const emptyEnv = runCli({ env: { ARCHITECTURE_PATTERNS_ROOT: '' } });
  assert.equal(emptyEnv.status, 2);

  const unknown = runCli({ args: ['--json'] });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument|--json/);

  const missingValue = runCli({ args: ['--root'] });
  assert.equal(missingValue.status, 2);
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
  assert.match(nameResult.stderr, /name/);

  const emptyDesc = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace(/^description:.*$/m, 'description: ""'));
  });
  assert.equal(runCli({ root: emptyDesc }).status, 1);

  const hidden = withCopy(t, (dir) => {
    const skill = read(path.join(dir, 'SKILL.md'));
    write(path.join(dir, 'SKILL.md'), skill.replaceAll('references/graph.json', 'references/graph.json'.replace('graph', 'hidden')));
    write(path.join(dir, 'SKILL.md'), `---\nname: architecture-patterns\ndescription: kept\n---\n\n\`\`\`\nREADME.md references/graph.json references/primary-sources.md\n\`\`\`\n`);
  });
  const hiddenResult = runCli({ root: hidden });
  assert.equal(hiddenResult.status, 1);
  assert.match(hiddenResult.stderr, /README\.md|graph\.json|primary-sources/);

  const flexible = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), `---\r\nname: architecture-patterns\r\ndescription: "Reworded skill"\r\n---\r\n\r\nSee \`README.md\`, [graph](references/graph.json) and references/primary-sources.md.\r\n`);
  });
  const flexibleResult = runCli({ root: flexible });
  assert.equal(flexibleResult.status, 0, flexibleResult.stderr);
});

test('graph structure and prototype keys', (t) => {
  const broken = withCopy(t, (dir) => write(path.join(dir, 'references', 'graph.json'), '{'));
  const brokenResult = runCli({ root: broken });
  assert.equal(brokenResult.status, 1);
  assert.match(brokenResult.stderr, /JSON|json/);
  assert.doesNotMatch(brokenResult.stderr, /SyntaxError|at /);

  const proto = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.related = ['toString'];
    saveGraph(dir, graph);
  });
  const protoResult = runCli({ root: proto });
  assert.equal(protoResult.status, 1);
  assert.match(protoResult.stderr, /toString/);

  const headingOnly = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'notes', 'delivery.md'), '# Only heading\n');
  });
  assert.equal(runCli({ root: headingOnly }).status, 1);

  const emptySources = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.sources = [];
    saveGraph(dir, graph);
  });
  assert.equal(runCli({ root: emptySources }).status, 1);

  const absNote = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.note = path.join(dir, 'references', 'notes', 'delivery.md');
    saveGraph(dir, graph);
  });
  const absResult = runCli({ root: absNote });
  assert.equal(absResult.status, 1);
  assert.match(absResult.stderr, /note/);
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
  assert.equal(runCli({ root: brokenLink }).status, 1);

  const absLink = withCopy(t, (dir) => {
    const abs = path.join(dir, 'references', 'notes', 'delivery.md');
    write(path.join(dir, 'README.md'), read(path.join(dir, 'README.md')).replace('references/notes/delivery.md', abs));
  });
  assert.equal(runCli({ root: absLink }).status, 1);

  const escaped = withCopy(t, (dir) => {
    const outside = path.join(os.tmpdir(), `outside-skill-${process.pid}.md`);
    t.after(() => fs.rmSync(outside, { force: true }));
    write(outside, '# outside\n');
    fs.symlinkSync(outside, path.join(dir, 'references', 'notes', 'escape.md'));
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[escape](references/notes/escape.md)\n`);
  });
  assert.equal(runCli({ root: escaped }).status, 1);

  const uncovered = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), read(path.join(dir, 'README.md')).replace('[Повтор POST или вебхука](references/notes/duplicate-integrations.md)', 'Повтор POST или вебхука'));
  });
  assert.equal(runCli({ root: uncovered }).status, 1);

  const orphan = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'patterns', 'orphan-pattern.md'), '# Orphan\n\nText.\n\n[Example](https://example.com/pattern)\n');
  });
  const orphanResult = runCli({ root: orphan });
  assert.equal(orphanResult.status, 1);
  assert.match(orphanResult.stderr, /orphan-pattern/);

  const imageOnly = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, read(note).replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', '![inbox](../patterns/webhook-inbox.md)'));
    const delivery = path.join(dir, 'references', 'notes', 'delivery.md');
    write(delivery, read(delivery).replace('[приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'inbox'));
  });
  assert.equal(runCli({ root: imageOnly }).status, 1);

  const anchors = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[top](#architecture-patterns)\n`);
  });
  assert.equal(runCli({ root: anchors }).status, 0, runCli({ root: anchors }).stderr);

  const coded = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\`\`\`md\n[broken](does-not-exist.md)\n\`\`\`\n`);
  });
  assert.equal(runCli({ root: coded }).status, 0, runCli({ root: coded }).stderr);
});

test('webhook route damages are independent of the delivery path', (t) => {
  const unlinked = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    const before = read(note);
    write(note, before.replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'приём вебхуков через inbox'));
    assert.notEqual(read(note), before);
    assert.match(read(path.join(dir, 'references', 'notes', 'delivery.md')), /webhook-inbox\.md/);
  });
  const unlinkedResult = runCli({ root: unlinked });
  assert.equal(unlinkedResult.status, 1);
  assert.match(unlinkedResult.stderr, /WEBHOOK|inbox|webhook-inbox/);

  const emptyConstraint = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'patterns', 'webhook-inbox.md'), `# Inbox\n\nText.\n\n## Ограничения\n\n## Источники\n\n- [Stripe](https://docs.stripe.com/webhooks#handle-duplicate-events)\n`);
  });
  assert.equal(runCli({ root: emptyConstraint }).status, 1);

  const fencedConstraint = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'patterns', 'webhook-inbox.md'), `# Inbox\n\nText.\n\n\`\`\`\n## Ограничения\n\nHidden.\n\`\`\`\n\n## Источники\n\n- [Stripe](https://docs.stripe.com/webhooks#handle-duplicate-events)\n`);
  });
  assert.equal(runCli({ root: fencedConstraint }).status, 1);

  const fragment = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    const url = graph.sources['webhook-inbox'].url;
    graph.sources['webhook-inbox'].url = url.includes('#') ? url.slice(0, url.indexOf('#')) : `${url}#mismatch`;
    saveGraph(dir, graph);
  });
  assert.equal(runCli({ root: fragment }).status, 1);

  const reworded = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    const before = read(file);
    write(file, before.replace('## Ограничения', '## Caveats and limits').replace('Поставщик может прислать семантический дубль', 'Vendor may send a semantic duplicate'));
    assert.notEqual(read(file), before);
  });
  assert.equal(runCli({ root: reworded }).status, 0, runCli({ root: reworded }).stderr);
});

test('full-prepare consumer query works on real data and fails on damaged copies', (t) => {
  const real = consumerQuery(defaultSkillRoot, 'delivery');
  assert.ok(real.length >= 1);
  for (const item of real) {
    assert.ok(item.excerpt.length > 0);
    assert.ok(item.sources.length > 0);
    for (const source of item.sources) {
      assert.match(source.url, /^https?:\/\//);
    }
  }
  const graph = loadGraph(defaultSkillRoot);
  assert.deepEqual(real.map((item) => item.id), ['delivery', ...graph.topics.delivery.related]);

  const copy = withCopy(t);
  const relocated = consumerQuery(copy, 'delivery');
  assert.deepEqual(relocated.map((item) => item.id), real.map((item) => item.id));

  const badNeighbor = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.related = ['missing-topic'];
    saveGraph(dir, graph);
  });
  assert.equal(runCli({ root: badNeighbor }).status, 1);
  assert.throws(() => consumerQuery(badNeighbor, 'delivery'));

  const emptyExcerpt = withCopy(t, (dir) => {
    write(path.join(dir, 'references', 'notes', 'http.md'), '# HTTP\n');
  });
  assert.equal(runCli({ root: emptyExcerpt }).status, 1);
  assert.throws(() => consumerQuery(emptyExcerpt, 'delivery'));
});

test('missing mentioned SKILL file and unknown source fail', (t) => {
  const missingSources = withCopy(t, (dir) => {
    fs.unlinkSync(path.join(dir, 'references', 'primary-sources.md'));
    write(path.join(dir, 'README.md'), read(path.join(dir, 'README.md')).replace('[первоисточник](references/primary-sources.md)', 'первоисточник'));
  });
  const missingResult = runCli({ root: missingSources });
  assert.equal(missingResult.status, 1);
  assert.match(missingResult.stderr, /primary-sources/);

  const unknownSource = withCopy(t, (dir) => {
    const graph = loadGraph(dir);
    graph.topics.delivery.sources = ['no-such-source'];
    saveGraph(dir, graph);
  });
  const sourceResult = runCli({ root: unknownSource });
  assert.equal(sourceResult.status, 1);
  assert.match(sourceResult.stderr, /no-such-source/);
  assert.throws(() => consumerQuery(unknownSource, 'delivery'), /unresolved source no-such-source/);

  const imageSource = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    const url = loadGraph(dir).sources['webhook-inbox'].url;
    const before = read(file);
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    write(file, before.replace(new RegExp(`\\[([^\\]]+)\\]\\(${escaped}\\)`, 'g'), `![$1](${url})`));
    assert.notEqual(read(file), before);
  });
  assert.equal(runCli({ root: imageSource }).status, 1);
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
  assert.match(commentedResult.stderr, /WEBHOOK|constraint|огранич/i);

  const shortcut = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n[missing file]\n\n[missing file]: does-not-exist.md\n`);
  });
  assert.equal(runCli({ root: shortcut }).status, 1);

  const escaped = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\\[example](does-not-exist.md)\n`);
  });
  assert.equal(runCli({ root: escaped }).status, 0, runCli({ root: escaped }).stderr);

  const nested = withCopy(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'references', 'patterns', 'sub'));
    write(path.join(dir, 'references', 'patterns', 'sub', 'nested.md'), '# Nested\n\nText.\n\n[Docs](https://example.com/nested)\n');
    const inbox = path.join(dir, 'references', 'patterns', 'webhook-inbox.md');
    write(inbox, `${read(inbox)}\n[nested](sub/nested.md)\n`);
  });
  const nestedResult = runCli({ root: nested });
  assert.equal(nestedResult.status, 1);
  assert.match(nestedResult.stderr, /nested/);

  const noslash = withCopy(t, (dir) => {
    const file = path.join(dir, 'references', 'patterns', 'transactional-outbox.md');
    write(file, read(file).replace('https://microservices.io/patterns/data/transactional-outbox.html', 'https:microservices.io/patterns/data/transactional-outbox.html'));
  });
  assert.equal(runCli({ root: noslash }).status, 1);

  const badYaml = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace(/^description:.*$/m, 'description: ['));
  });
  const yamlResult = runCli({ root: badYaml });
  assert.equal(yamlResult.status, 1);
  assert.match(yamlResult.stderr, /description|frontmatter|SKILL/);

  const quoted = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace(/^description:.*$/m, 'description: "[Guide] Architecture patterns"'));
  });
  assert.equal(runCli({ root: quoted }).status, 0, runCli({ root: quoted }).stderr);

  const unusedDef = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${read(note).replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'приём вебхуков через inbox')}\n[inbox]: ../patterns/webhook-inbox.md\n`);
  });
  assert.equal(runCli({ root: unusedDef }).status, 1);

  const titledDef = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${read(note).replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'приём вебхуков через inbox')}\n[inbox]: ../patterns/other.md\n  "see [Приём вебхуков через inbox](../patterns/webhook-inbox.md)"\n`);
  });
  assert.equal(runCli({ root: titledDef }).status, 1);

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
    const leaked = extractLinks(variant.markdown).filter((link) => link.kind === 'link' && link.dest === '../patterns/webhook-inbox.md');
    assert.equal(leaked.length, 0, variant.name);
    const damaged = withCopy(t, (dir) => {
      const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
      write(note, `${read(note).replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'приём вебхуков через inbox')}\n${variant.markdown}`);
    });
    const damagedResult = runCli({ root: damaged });
    assert.equal(damagedResult.status, 1, variant.name);
    assert.match(damagedResult.stderr, /WEBHOOK/, variant.name);
  }

  const realBesideUnused = '[Приём вебхуков через inbox](../patterns/webhook-inbox.md)\n\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  const kept = extractLinks(realBesideUnused).filter((link) => link.kind === 'link' && link.dest === '../patterns/webhook-inbox.md');
  assert.equal(kept.length, 1);
  const realLinks = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${read(note)}\n\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n`);
  });
  assert.equal(runCli({ root: realLinks }).status, 0, runCli({ root: realLinks }).stderr);

  const dbl = withCopy(t, (dir) => {
    write(path.join(dir, 'README.md'), `${read(path.join(dir, 'README.md'))}\n\\\\[example](does-not-exist.md)\n`);
  });
  assert.equal(runCli({ root: dbl }).status, 1);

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

function withoutLiveInboxLink(noteText) {
  return noteText.replace('[Приём вебхуков через inbox](../patterns/webhook-inbox.md)', 'приём вебхуков через inbox');
}

function inboxLinks(markdown) {
  return extractLinks(markdown).filter((link) => link.kind === 'link' && link.dest === '../patterns/webhook-inbox.md');
}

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
});

test('paragraph continuation keeps a visible inbox link', (t) => {
  const markdown = 'see the unused title\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(markdown).length, 1);
  const kept = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${withoutLiveInboxLink(read(note))}\n${markdown}`);
  });
  assert.equal(runCli({ root: kept }).status, 0, runCli({ root: kept }).stderr);

  const paragraphLink = 'See [Приём](../patterns/webhook-inbox.md) here\n[inbox]: ../patterns/transactional-outbox.md\n';
  assert.equal(inboxLinks(paragraphLink).length, 1);
});

test('definition block boundaries keep real links and skip unused titles', (t) => {
  const headingThenDef = '## Extra\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
  assert.equal(inboxLinks(headingThenDef).length, 0);

  const twoDefs = '[other]: ../patterns/other.md\n[inbox]: ../patterns/transactional-outbox.md "see\n[Приём](../patterns/webhook-inbox.md)"\n';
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

  const liveWithCrlf = withCopy(t, (dir) => {
    const note = path.join(dir, 'references', 'notes', 'duplicate-integrations.md');
    write(note, `${read(note)}\n\n  [inbox]: ../patterns/transactional-outbox.md "see\r\n  [Приём](../patterns/webhook-inbox.md)"\r\n`);
  });
  assert.equal(runCli({ root: liveWithCrlf }).status, 0, runCli({ root: liveWithCrlf }).stderr);
});

test('independent damages are all reported and original corpus stays intact', (t) => {
  const before = read(path.join(defaultSkillRoot, 'SKILL.md'));
  const copy = withCopy(t, (dir) => {
    write(path.join(dir, 'SKILL.md'), read(path.join(dir, 'SKILL.md')).replace('name: architecture-patterns', 'name: broken-skill'));
    write(path.join(dir, 'references', 'graph.json'), '{');
  });
  const result = runCli({ root: copy });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SKILL/);
  assert.match(result.stderr, /GRAPH/);
  assert.equal(read(path.join(defaultSkillRoot, 'SKILL.md')), before);
  const again = runCli();
  assert.equal(again.status, 0, again.stderr);
});
