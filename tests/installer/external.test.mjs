import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPlan, discoverClients } from '../../installer/plan.mjs';
import { loadRelease, prepareSelection } from '../../installer/release.mjs';
import { digest } from '../../installer/state.mjs';
import { applyPlan, readReceipt } from '../../installer/transaction.mjs';

test('adapted external output is reused offline for no-op, while reinstall requires source bytes', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'k-skills-external-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const home = join(temp, 'home');
  const root = join(temp, 'package');
  const localRoot = join(temp, 'originals');
  await mkdir(join(root, 'external'), { recursive: true });
  await mkdir(join(root, 'installer/adapters'), { recursive: true });
  await mkdir(join(localRoot, 'obsidian-cli'), { recursive: true });
  await mkdir(home);
  for (const name of ['external/prepare.mjs', 'external/prepare.py', 'installer/adapters/index.mjs']) {
    await copyFile(new URL('../../' + name, import.meta.url), join(root, name));
  }
  const input = Buffer.from('---\nname: obsidian-cli\ndescription: Original\n---\n');
  const output = Buffer.from(input.toString().replace('Original', 'Adapted description'));
  const start = input.indexOf('Original');
  const line = [start, start + 'Original'.length, 'Adapted description'];
  await writeFile(join(root, 'external/obsidian-edits.json'), JSON.stringify([line]));
  await writeFile(join(localRoot, 'obsidian-cli/SKILL.md'), input);
  await writeFile(join(localRoot, 'obsidian-cli/extra.md'), 'ignored');
  const release = await loadRelease();
  release.root = root;
  const component = release.components.get('obsidian-cli');
  component.files = [{ path: 'SKILL.md', slot: 'skills', bytes: input.length, sha256: digest(input), mode: '0600' }];
  const original = release.catalog['obsidian-cli'];
  release.catalog = { 'obsidian-cli': { ...original, files: {
    'SKILL.md': { source: 'SKILL.md', bytes: input.length, sha256: digest(input), resultSha256: digest(output) },
  } } };
  await writeFile(join(root, 'external/sources.json'), JSON.stringify(release.catalog));
  await writeFile(join(home, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const env = { ...process.env, HOME: home, PATH: home + ':' + process.env.PATH };
  const clients = await discoverClients(env, []);
  const context = { env, home, clients, release };
  const selection = [{ client: 'codex', scope: 'user', id: 'obsidian-cli' }];
  const plan = (action, receipt, prepared) => buildPlan({ ...context, action, receipt, selection, prepared });
  assert.deepEqual((await plan('install', null)).needed, ['obsidian-cli']);
  assert.deepEqual((await plan('install', null, new Map())).needed, ['obsidian-cli']);
  const prepared = await prepareSelection(release, ['obsidian-cli'], { home, localRoot });
  assert.deepEqual([...prepared], [['obsidian-cli/SKILL.md', output]]);
  await applyPlan(context, await plan('install', null, prepared), prepared, () => {});
  const receipt = await readReceipt(context);
  const [file] = receipt.entries[0].files;
  assert.equal(file.sha256, digest(output));
  assert.equal(file.bytes, output.length);
  await rm(localRoot, { recursive: true });
  env.PATH = home;
  for (const action of ['install', 'update']) {
    const repeated = await plan(action, receipt);
    assert.deepEqual(repeated.needed, []);
    assert.deepEqual(repeated.operations, []);
  }
  assert.deepEqual((await plan('reinstall', receipt)).needed, ['obsidian-cli']);
});
