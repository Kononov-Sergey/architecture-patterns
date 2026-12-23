import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyBundledMarkup } from '../../installer/verify.mjs';
import { compareVersions, loadRelease, parseReleaseManifest } from '../../installer/release.mjs';

const manifest = JSON.parse(await readFile(new URL('../../release/manifest.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../external/sources.json', import.meta.url)));
const cases = JSON.parse(await readFile(new URL('../release/manifest-cases.json', import.meta.url)));
const parse = (value, sources = catalog) => parseReleaseManifest(Buffer.from(JSON.stringify(value)), sources);

test('validates pinned preview, v1 example and the single executable exception', async () => {
  const release = await loadRelease();
  assert.equal(release.manifest.release, '0.0.0-preview.2');
  assert.equal(release.components.size, 46);
  assert.deepEqual(parse(cases.valid, {}).manifest.profile.roles, ['demo-reviewer']);
  const executable = [...release.components.values()].flatMap((entry) => entry.files
    .filter((file) => file.mode === '0700').map((file) => entry.id + '/' + file.path));
  assert.deepEqual(executable, ['babysit-pr/scripts/pr-wait']);
  assert.ok(compareVersions('0.0.0-preview.10', '0.0.0-preview.2') > 0);
});

test('rejects undefined schema, invalid roles, executable mode drift and unresolved dependencies', () => {
  for (const mutate of [
    (value) => { value.schema = 3; },
    (value) => { value.schema = 1; },
    (value) => { value.profile.roles = [{}]; },
    (value) => { value.components[0].files[0].mode = '0700'; },
    (value) => { value.components[0].requires = [{ id: 'missing', version: '1.0.0' }]; },
    (value) => { value.components[0].requires = [{ id: value.components[0].id, version: value.components[0].version }]; },
    (value) => { value.components[0].files[0].path = 'x/../y'; },
    (value) => { value.components[0].extra = true; },
  ]) {
    const input = structuredClone(manifest);
    mutate(input);
    assert.throws(() => parse(input));
  }
});

test('markup distinguishes YAML comments from actual descriptions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'k-skills-markup-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await symlink(fileURLToPath(new URL('../../validators', import.meta.url)), join(root, 'validators'));
  await mkdir(join(root, 'demo'));
  const entry = { id: 'demo', source: 'bundled', sourceDir: 'demo', files: [{ path: 'SKILL.md' }] };
  const release = { root, components: new Map([[entry.id, entry]]),
    sources: new Map([['bundled', { distribution: 'repack' }]]) };
  for (const [description, valid] of [
    ['# comment', false], ['"" # comment', false], ["'' # comment", false],
    ['> # comment', false], ['> # comment\n  real text', true],
    ['"A # literal" # comment', true], ["'Valid text' # comment", true], ['Plain # comment', true],
  ]) {
    await writeFile(join(root, 'demo/SKILL.md'), '---\nname: demo\ndescription: ' + description + '\n---\n');
    assert.equal((await verifyBundledMarkup(release)).length === 0, valid, description);
  }
});
