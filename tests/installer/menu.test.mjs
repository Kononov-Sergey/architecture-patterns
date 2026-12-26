import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { choose, mainMenu, showTools } from '../../installer/menu.mjs';
import { buildPlan, discoverClients, expandSelection } from '../../installer/plan.mjs';
import { loadRelease, prepareSelection } from '../../installer/release.mjs';
import { applyPlan, planRollback, readReceipt } from '../../installer/transaction.mjs';
import { verifyEntries } from '../../installer/verify.mjs';

async function fixture(t, tools) {
  const home = await mkdtemp(join(tmpdir(), 'ks-menu-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const bin = join(home, 'bin');
  await mkdir(bin);
  for (const name of tools) {
    await writeFile(join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  }
  const env = { HOME: home, PATH: bin };
  return { home, env, clients: await discoverClients(env, []), release: await loadRelease() };
}

function dialog(...answers) {
  const lines = [];
  return {
    lines,
    write: (line) => lines.push(line),
    ask: async () => {
      assert.ok(answers.length, 'unexpected extra question');
      return answers.shift();
    },
  };
}

test('first Enter selects every skill for each detected client, subsequent Enter preserves the subset', async (t) => {
  const context = await fixture(t, ['codex', 'cursor-agent']);
  const { ask, write, lines } = dialog('', '');
  const action = await mainMenu(context, {}, null, false, ask, write);
  assert.equal(action, 'full');
  const all = await choose(action, context, null, ask, write);
  assert.equal(all.length, 92);
  assert.deepEqual(new Set(all.map((p) => p.client)), new Set(['codex', 'cursor']));
  assert.ok(lines.some((line) => line.includes('┌─ ks-kit ' + context.release.manifest.release)));
  assert.ok(lines.some((line) => line.includes('Не найдены') && line.includes('Antigravity')));
  const receipt = { entries: all.slice(0, 2) };
  assert.equal(await mainMenu(context, {}, receipt, false, ask, write), 'update');
  assert.deepEqual(await choose('update', context, receipt, ask, write), receipt.entries);
});

test('missing clients offer setup, rediscovery works, MCP and delegation never claim session access', async (t) => {
  const context = await fixture(t, []);
  const { write, lines } = dialog();
  const missing = await showTools(context, write);
  assert.ok(['T3 Code', 'GitHub CLI', 'Cursor', 'Antigravity', 'Codex'].every((name) => missing.includes(name)));
  const ask = async (prompt) => {
    if (prompt.includes('снова')) await writeFile(join(context.env.PATH, 'codex'), '', { mode: 0o700 });
    return '';
  };
  assert.equal(await mainMenu(context, { roots: [] }, null, false, ask, write), 'full');
  assert.ok(lines.some((line) => line.includes('https://t3.codes/')));
  assert.ok(lines.some((line) => /MCP и делегирование.*не проверен/.test(line)));
  assert.deepEqual(await readdir(context.home), ['bin']);
});

test('explicit workspace takes priority, and custom choice lists each skill just once', async (t) => {
  const context = await fixture(t, ['codex', 'cursor']);
  const root = join(context.home, 'project');
  await mkdir(root);
  context.clients = await discoverClients(context.env, [{ client: 'cursor', root, scope: 'workspace' }]);
  const all = await choose('full', context, null);
  assert.equal(all.length, 46);
  assert.ok(all.every((p) => p.client === 'cursor' && p.scope === 'workspace'));
  const { ask, write, lines } = dialog('1 2', '1');
  const custom = await choose('custom', context, null, ask, write);
  assert.equal(lines.filter((line) => line.includes('architecture-patterns')).length, 1);
  assert.deepEqual(custom, ['codex', 'cursor'].map((client) => ({ client, scope: 'user', id: 'architecture-patterns' })));
});

test('Full Stop pulls in Full Send and its transitive requirements once, all revert together', async (t) => {
  const context = await fixture(t, ['codex']);
  const selection = [{ client: 'codex', scope: 'user', id: 'full-stop' }];
  const plan = await buildPlan({ ...context, action: 'install', selection, receipt: null,
    env: { ...context.env, PATH: context.env.PATH + ':/usr/bin' } });
  assert.deepEqual(plan.after.map((p) => p.id), ['babysit-pr', 'file-pr', 'full-send', 'full-stop', 'ponytail',
    'ponytail-review', 'preferred-models', 'sol-loop']);
  assert.equal(plan.included.length, 7);
  const bytes = await prepareSelection(context.release, plan.needed);
  await applyPlan(context, plan, bytes, async () => {
    assert.deepEqual((await verifyEntries(context, plan.after)).problems, []);
  });
  const receipt = await readReceipt(context);
  const undo = await planRollback(context, receipt);
  await applyPlan(context, undo, undo.prepared, () => {});
  assert.deepEqual((await readReceipt(context)).entries, []);
  assert.ok(!(await readdir(context.home)).includes('.agents'));
});

test('selective version change keeps dependent skills compatible within the same client', async () => {
  const release = await loadRelease();
  const selection = [{ client: 'cursor', scope: 'user', id: 'preferred-models' }];
  const prior = ['cursor', 'codex'].map((client) => ({ client, scope: 'user', id: 'full-prepare',
    requires: [{ id: 'preferred-models', version: '0.0.9' }] }));
  const targets = expandSelection(selection, prior, release);
  assert.ok(targets.every((t) => t.client === 'cursor'));
  assert.deepEqual(targets.map((t) => t.id).sort(), ['full-prepare', 'interview-me', 'ponytail', 'preferred-models']);
});

test('unavailable workspace never silently redirects a full install or hides manual choice', async (t) => {
  const context = await fixture(t, ['codex']);
  const root = join(context.home, 'project');
  await mkdir(root);
  const roots = [{ client: 'cursor', root, scope: 'workspace' }];
  context.clients = await discoverClients(context.env, roots);
  const { ask, write, lines } = dialog('', '1', '1');
  const action = await mainMenu(context, { roots }, null, false, ask, write);
  assert.equal(action, 'custom');
  assert.ok(lines.some((line) => line.includes('рабочей области клиент не найден')));
  assert.ok(lines.every((line) => !line.includes('Клиенты не найдены') && !line.includes('Установить полный набор')));
  assert.deepEqual(await choose(action, context, null, ask, write),
    [{ client: 'codex', scope: 'user', id: 'architecture-patterns' }]);
});

test('selecting all scopes prompts again before the skill list', async (t) => {
  const context = await fixture(t, ['cursor']);
  const root = join(context.home, 'project');
  await mkdir(root);
  context.clients = await discoverClients(context.env, [{ client: 'cursor', root, scope: 'workspace' }]);
  const { ask, write, lines } = dialog('*', '1 2', '', '1');
  const selection = await choose('custom', context, null, ask, write);
  assert.deepEqual(selection, [{ client: 'cursor', scope: 'workspace', id: 'architecture-patterns' }]);
  assert.equal(lines.filter((line) => line.includes('только одну область')).length, 2);
  assert.equal(lines.filter((line) => line.includes('Скиллы ·')).length, 1);
});
