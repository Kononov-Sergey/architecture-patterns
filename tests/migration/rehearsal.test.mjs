import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const nested = 'skills/architecture-patterns';
const portable = ['SKILL.md', 'README.md', 'references', 'assets'];
const card = 'references/notes/delivery.md';
const marker = 'Контрольная правка репетиции.';
const read = file => fs.readFileSync(file, 'utf8');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function locate(tree) {
  const roots = [tree, path.join(tree, nested)].filter(root => stat(path.join(root, 'SKILL.md')));
  assert.equal(roots.length, 1, 'expected one SKILL.md');
  if (roots[0] !== tree) {
    for (const dir of ['skills', nested]) assert.ok(stat(path.join(tree, dir)).isDirectory());
  }
  return roots[0];
}

// Collect types without following links or opening special files. Only then read bytes.
function snapshot(root) {
  assert.ok(stat(root)?.isDirectory(), 'missing directory');
  const entries = new Map();
  function scan(name) {
    const file = path.join(root, name);
    const item = fs.lstatSync(file);
    if (item.isDirectory()) {
      const children = fs.readdirSync(file).sort().map(child => path.join(name, child));
      entries.set(name, { children });
      children.forEach(scan);
    } else if (item.isSymbolicLink()) {
      entries.set(name, { link: fs.readlinkSync(file) });
    } else {
      assert.ok(item.isFile(), 'special file');
      entries.set(name, {});
    }
  }
  portable.forEach(scan);
  for (const name of portable.slice(0, 2)) assert.deepEqual(entries.get(name), {});
  for (const name of portable.slice(2)) assert.ok(entries.get(name).children);
  assert.deepEqual(entries.get('assets/icon.svg'), {}, 'expected regular icon');
  assert.ok(stat(path.join(root, 'assets/icon.svg')).size, 'empty icon');

  // Follow edges of the inventory, never paths supplied by a link outside it.
  const checked = new Set();
  function visit(name, ancestors = new Set()) {
    if (checked.has(name)) return;
    assert.ok(!ancestors.has(name), 'link cycle');
    const entry = entries.get(name);
    assert.ok(entry, 'missing or non-portable target');
    ancestors.add(name);
    if (entry.link) {
      assert.ok(!path.isAbsolute(entry.link), 'absolute link');
      let target = path.dirname(name);
      for (const part of entry.link.split('/')) {
        assert.ok(target === '.' || entries.get(target)?.children, 'indirect directory');
        target = path.join(target, part);
        assert.ok(target === '.' || entries.has(target), 'missing or non-portable target');
      }
      visit(target, ancestors);
      fs.realpathSync(path.join(root, name)); // Also reject paths the OS cannot resolve.
    }
    entry.children?.forEach(child => visit(child, ancestors));
    ancestors.delete(name);
    checked.add(name);
  }
  portable.forEach(name => visit(name));
  const bytes = new Map();
  for (const [name, entry] of entries) {
    if (!entry.link && !entry.children) bytes.set(name, fs.readFileSync(path.join(root, name)));
  }
  return { entries, bytes };
}

function copy(from, to) {
  fs.mkdirSync(to);
  for (const name of portable) {
    fs.cpSync(path.join(from, name), path.join(to, name), {
      recursive: true, dereference: false, verbatimSymlinks: true,
    });
  }
}

function validate(root, expected) {
  const result = spawnSync(process.execPath, [path.join(repo, 'validators/check.mjs'), '--root', root], {
    cwd: os.tmpdir(), env: {}, encoding: 'utf8',
  });
  assert.equal(result.status, 0, 'validator exit ' + result.status + ': ' + result.stderr);
  assert.equal(result.stdout.trim(), 'OK ' + fs.realpathSync(expected));
}

// Model the filesystem query from full-prepare. The CLI checks the complete graph and webhook route.
function query(root) {
  const refs = path.join(root, 'references');
  const { topics, sources } = JSON.parse(read(path.join(refs, 'graph.json')));
  return ['delivery', ...topics.delivery.related].map(id => {
    const topic = topics[id];
    const note = read(path.join(refs, topic.note));
    assert.ok(note.trim() && topic.sources.length);
    return { id, note, sources: topic.sources.map(key => {
      const source = sources[key];
      assert.ok(source.title.trim() && /^https?:\/\//.test(source.url));
      return source;
    }) };
  });
}

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-migration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

const source = locate(repo);
const initial = snapshot(source);

function fixture(t, layout = '') {
  const dir = sandbox(t);
  const tree = path.join(dir, 'checkout');
  const old = path.join(tree, layout);
  const next = path.join(dir, 'independent');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  const dev = path.join(dir, 'baseline');
  const alias = 'assets/icon-alias.svg';
  copy(source, dev);
  fs.symlinkSync('icon.svg', path.join(dev, alias));
  const base = snapshot(dev);
  copy(dev, old);
  assert.equal(locate(tree), old);
  fs.appendFileSync(path.join(old, card), '\n' + marker + '\n');

  const prepare = path.join(dir, 'skills/full-prepare');
  fs.mkdirSync(prepare, { recursive: true });
  const node = path.join(path.dirname(prepare), 'architecture-patterns');
  const client = path.join(dir, 'client');
  const original = './' + path.relative(path.dirname(node), old);
  const destination = path.relative(path.dirname(node), next);
  fs.symlinkSync(original, node);
  fs.symlinkSync('skills/architecture-patterns', client);
  const sibling = path.join(prepare, '../architecture-patterns');
  validate(client, old);
  const before = query(sibling);
  assert.ok(before[0].note.includes(marker));

  function binding(text, target) {
    assert.ok(stat(node)?.isSymbolicLink(), 'expected symlink');
    assert.equal(fs.readlinkSync(node), text, 'binding changed');
    assert.equal(fs.readlinkSync(client), 'skills/architecture-patterns');
    assert.equal(fs.realpathSync(client), target);
  }

  function accept(text, target) {
    binding(text, target);
    validate(client, target);
    assert.deepEqual(query(sibling), before);
    assert.equal(fs.readlinkSync(path.join(client, alias)), 'icon.svg');
    assert.deepEqual(fs.readFileSync(path.join(client, alias)), base.bytes.get('assets/icon.svg'));
  }

  // Both expected paths are fixed under the canonical sandbox, even if a parent is rebound.
  function checkTarget(root) {
    assert.equal(fs.realpathSync(root), root, 'canonical target changed');
  }

  let saved;
  function stage() {
    checkTarget(old);
    saved = snapshot(old);
    assert.ok(isDeepStrictEqual(saved.entries, base.entries), 'composition changed');
    assert.ok(isDeepStrictEqual(snapshot(dev), base), 'development source diverged');
    copy(old, next);
  }

  function replace(from, to, text, replacement) {
    checkTarget(from);
    checkTarget(to);
    snapshot(to);
    validate(to, to);
    assert.ok(isDeepStrictEqual(snapshot(old), saved), 'old changed');
    assert.ok(isDeepStrictEqual(snapshot(next), saved), 'copy changed');
    assert.deepEqual(query(to), before);
    checkTarget(to);
    binding(text, from);
    fs.symlinkSync(replacement, node + '.tmp');
    fs.renameSync(node + '.tmp', node);
  }

  function rollback() {
    replace(next, old, destination, original);
    accept(original, old);
  }

  function activate(postCheck = () => {}) {
    replace(old, next, original, destination);
    try {
      accept(destination, next);
      postCheck();
    } catch (error) {
      rollback();
      throw error;
    }
  }
  return { tree, dev, old, next, node, client, stage, activate, rollback, acceptNew: () => accept(destination, next) };
}

for (const layout of ['', nested]) {
  test((layout || 'root') + ' — external failure restores exact binding and local edit', t => {
    const f = fixture(t, layout);
    const original = fs.readlinkSync(f.node);
    f.stage();
    let start;
    assert.throws(() => f.activate(() => {
      assert.equal(fs.realpathSync(f.client), fs.realpathSync(f.next));
      start = process.hrtime.bigint();
      throw new Error('external failure');
    }), /external failure/);
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    assert.equal(fs.readlinkSync(f.node), original);
    const lost = Number(!read(path.join(f.client, card)).includes(marker));
    t.diagnostic('lost_edits=' + lost + ' rollback_ms=' + elapsed.toFixed(1));
    assert.equal(lost, 0);
  });

  test((layout || 'root') + ' — independent after removing temporary checkout', t => {
    const f = fixture(t, layout);
    f.stage();
    f.activate();
    fs.rmSync(f.tree, { recursive: true });
    assert.equal(stat(f.tree), undefined);
    assert.throws(() => validate(f.old, f.old), /validator exit 2/);
    assert.throws(f.rollback, { code: 'ENOENT' });
    f.acceptNew();
    assert.deepEqual(snapshot(f.next).bytes.get('assets/icon.svg'), initial.bytes.get('assets/icon.svg'));
  });
}

test('ambiguous layout, missing root and invalid icon', t => {
  const tree = sandbox(t);
  assert.throws(() => locate(tree), /one SKILL/);
  const f = fixture(t);
  fs.mkdirSync(path.join(f.old, nested), { recursive: true });
  fs.symlinkSync('missing', path.join(f.old, nested, 'SKILL.md'));
  assert.throws(() => locate(f.tree), /one SKILL/);
  const icon = path.join(f.old, 'assets/icon.svg');
  fs.unlinkSync(icon);
  assert.throws(() => f.stage(), /regular icon/);
  fs.symlinkSync('../README.md', icon);
  assert.throws(() => f.stage(), /regular icon/);
  fs.unlinkSync(icon);
  fs.writeFileSync(icon, '');
  assert.throws(() => f.stage(), /empty icon/);
  assert.equal(stat(f.next), undefined);
});

test('reject unsafe objects before copying', t => {
  const f = fixture(t);
  const link = path.join(f.old, 'assets/x');
  fs.mkdirSync(path.join(f.old, 'validators'));
  fs.writeFileSync(path.join(f.old, 'validators/check.mjs'), '');
  for (const target of [path.join(f.old, card), 'missing', '../../client', '../validators/check.mjs', '.', 'x']) {
    fs.symlinkSync(target, link);
    assert.throws(() => f.stage(), /absolute link|non-portable target|link cycle/);
    fs.unlinkSync(link);
  }
  assert.equal(spawnSync('mkfifo', [link]).status, 0);
  assert.throws(() => f.stage(), /special file/);
  assert.equal(stat(f.next), undefined);
  assert.equal(fs.realpathSync(f.client), fs.realpathSync(f.old));
});

test('unknown additions and diverged checkout block staging', t => {
  const f = fixture(t);
  const other = fixture(t);
  fs.appendFileSync(path.join(other.dev, card), 'DEV');
  assert.throws(other.stage, /source diverged/);
  assert.ok(read(path.join(other.dev, card)).endsWith('DEV'));
  assert.equal(stat(other.next), undefined);
  fs.writeFileSync(path.join(f.old, 'assets/local'), 'extra');
  assert.throws(() => f.stage(), /composition changed/);
  assert.equal(stat(f.next), undefined);
});

test('failed preflight leaves the existing binding alone', t => {
  for (const [change, reason] of [
    [f => fs.writeFileSync(path.join(f.next, 'references/graph.json'), '{'), /validator exit 1/],
    [f => {
      const alias = path.join(f.next, 'assets/icon-alias.svg');
      fs.unlinkSync(alias);
      fs.symlinkSync('missing', alias);
    }, /non-portable target/],
    [f => fs.appendFileSync(path.join(f.old, card), 'later'), /old changed/],
    [f => { fs.unlinkSync(f.node); fs.mkdirSync(f.node); }, /expected symlink/],
    [f => { fs.unlinkSync(f.node); fs.symlinkSync(f.old, f.node); }, /binding changed/],
  ]) {
    const f = fixture(t);
    f.stage();
    change(f);
    const binding = fs.lstatSync(f.node).ino;
    assert.throws(f.activate, reason);
    assert.equal(fs.lstatSync(f.node).ino, binding);
  }
});

test('rollback refuses later changes without overwriting them', t => {
  for (const [change, reason] of [
    [f => fs.appendFileSync(path.join(f.next, 'README.md'), 'later'), /copy changed/],
    [f => fs.appendFileSync(path.join(f.old, 'README.md'), 'later'), /old changed/],
    [f => fs.writeFileSync(path.join(f.old, 'references/graph.json'), '{'), /validator exit 1/],
    [f => { fs.unlinkSync(f.node); fs.symlinkSync(f.next, f.node); }, /binding changed/],
  ]) {
    const f = fixture(t);
    f.stage();
    f.activate();
    change(f);
    const before = [fs.readlinkSync(f.node), snapshot(f.old), snapshot(f.next)];
    assert.throws(f.rollback, reason);
    assert.deepEqual([fs.readlinkSync(f.node), snapshot(f.old), snapshot(f.next)], before);
  }
});

test('unchanged link text cannot authorize rollback through a replaced parent', t => {
  const f = fixture(t, nested);
  f.stage();
  f.activate();
  fs.renameSync(f.tree, f.tree + '-moved');
  fs.symlinkSync(f.tree + '-moved', f.tree);
  assert.throws(f.rollback, /canonical target changed/);
  f.acceptNew();
});

test('repository source stays intact', () => assert.deepEqual(snapshot(source), initial));
