import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { currentFile, findExecutable, mountOptions, pairKey, resolveComponent, sameFile, validateEntries } from './plan.mjs';
import { fileLimit } from './release.mjs';
import { readOrdinary, within } from './state.mjs';
import { hasJournal, readReceipt, rollbackAvailable } from './transaction.mjs';

const execute = promisify(execFile);

function checkMarkup(markdown, path, componentRoot, entry, files, entries, release, parseMarkdown) {
  const notices = [];
  const problems = [];
  if (path === join(componentRoot, 'SKILL.md')) {
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1] ?? '';
    const name = /^name:[ \t]*(.*)$/m.exec(header)?.[1].trim().replace(/^(['"])(.*?)\1$/, '$2');
    const description = /^description:[ \t]*([^\r\n]*)([\r\n]+(?:[ \t]+[^\r\n]*[\r\n]*)*)/m.exec(header + '\n');
    const inline = description?.[1].trim() ?? '';
    const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(?:\s+#.*)?$/.exec(inline);
    const text = /^[>|][+-]?(?:\s+#.*)?$/.test(inline) ? description[2].trim() :
      quoted ? (quoted[1] ?? quoted[2]).trim() :
        (/^['"]|^#/.test(inline) ? '' : inline.replace(/\s+#.*$/, '').trim());
    if (name !== entry.id || !text) problems.push(path + ': неверные метаданные скилла');
  }
  const exists = (names, target) => target === '' || names.has(target) ||
    [...names].some((name) => name.startsWith(target + '/'));
  for (const { dest: href } of parseMarkdown(markdown).links) {
    if (!href || href.startsWith('#') || /^(?:https?:\/\/|mailto:)/i.test(href)) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(href.split(/[?#]/)[0]);
    } catch {
      decoded = null;
    }
    const unsafe = !decoded || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(decoded) || /[\\\u0000-\u001f]/.test(decoded);
    const target = unsafe ? null : resolve(dirname(path), decoded);
    const parent = dirname(componentRoot);
    if (!target || target === parent || !within(parent, target)) {
      problems.push(path + ': недопустимая ссылка ' + href);
    } else if (within(componentRoot, target)) {
      if (!exists(files, relative(componentRoot, target))) problems.push(path + ': отсутствует цель ссылки ' + href);
    } else {
      const [neighbor, ...tail] = relative(parent, target).split('/');
      const installed = entries.find((other) => other.id === neighbor && other.client === entry.client &&
        other.root === entry.root && other.scope === entry.scope && other.kind === entry.kind);
      const known = installed ?? release.components.get(neighbor);
      if (!known || !exists(new Set(known.files.map((file) => file.path)), tail.join('/')) ||
        (!installed && entry.requires.some(({ id }) => id === neighbor))) {
        problems.push(path + ': отсутствует цель ссылки ' + href);
      } else if (!installed) {
        notices.push(path + ': соседний компонент не установлен: ' + neighbor);
      }
    }
  }
  return { notices, problems };
}

export async function verifyBundledMarkup(release) {
  const { parseMarkdown } = await import(pathToFileURL(join(release.root, 'validators/check.mjs')).href);
  const bundled = [...release.components.values()].filter((entry) => release.sources.get(entry.source).distribution === 'repack');
  const problems = [];
  for (const entry of bundled) {
    const componentRoot = join(release.root, entry.sourceDir);
    const files = new Set(entry.files.map((file) => file.path));
    for (const file of entry.files.filter(({ path }) => path.endsWith('.md'))) {
      const path = join(componentRoot, file.path);
      const input = await readOrdinary(path, release.root, fileLimit);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(input.bytes);
      problems.push(...checkMarkup(text, path, componentRoot, entry, files, bundled, release, parseMarkdown).problems);
    }
  }
  return problems;
}

export async function verifyEntries(context, entries, affected) {
  const { home, release, clients, env } = context;
  await validateEntries(entries, clients, release);
  const notices = [];
  const problems = [];
  const { parseMarkdown } = await import(pathToFileURL(join(release.root, 'validators/check.mjs')).href);
  for (const entry of entries) {
    if (affected && !affected.has(pairKey(entry))) continue;
    const client = clients.find((c) => c.client === entry.client && c.scope === entry.scope && c.root === entry.root);
    const adapter = await resolveComponent(release, client, entry);
    if (!affected || !adapter.available) notices.push(entry.client + ' ' + entry.id + '@' + entry.version + ': ' +
      (adapter.available ? 'доступен, загрузка в сессии не проверена' : 'клиент недоступен'));
    const files = new Set(entry.files.map((file) => file.path));
    const skill = entry.files.find((file) => file.path === 'SKILL.md');
    const componentRoot = skill ? dirname(join(entry.root, skill.relativePath)) : entry.root;
    for (const file of entry.files) {
      const path = join(entry.root, file.relativePath);
      let current;
      try {
        current = await currentFile(path, home);
      } catch (error) {
        problems.push(path + ': ' + error.message);
        continue;
      }
      if (!current || !sameFile(current, file)) {
        problems.push(path + (current ? ': изменились содержимое или режим' : ': отсутствует'));
        continue;
      }
      if (file.mode === '0700') {
        try {
          await access(path, constants.X_OK);
          if ((await mountOptions(path, context.mountinfo)).includes('noexec')) throw new Error('noexec');
        } catch {
          problems.push(path + ': прямой запуск недоступен');
        }
        if (!await findExecutable('python3', env) || !await findExecutable('env', { PATH: '/usr/bin' })) {
          notices.push(path + ': отсутствует среда Python');
        }
      }
      if (!file.path.endsWith('.md')) continue;
      const input = await readOrdinary(path, home, fileLimit);
      const markdown = new TextDecoder('utf-8', { fatal: true }).decode(input.bytes);
      const report = checkMarkup(markdown, path, componentRoot, entry, files, entries, release, parseMarkdown);
      problems.push(...report.problems);
      notices.push(...report.notices);
    }
    if (entry.validator === 'architecture-patterns' && !problems.length) {
      try {
        await execute(process.execPath, ['--no-global-search-paths', join(release.root, 'validators/check.mjs'),
          '--root', componentRoot], { env, cwd: release.root });
      } catch (error) {
        problems.push(entry.id + ': ' + (error.stderr?.trim() || 'проверка корпуса не пройдена'));
      }
    }
  }
  return { notices, problems };
}

export async function verifyInstallation(context) {
  if (await hasJournal(context.home, context.lockRoots)) return { notices: [], problems: ['Есть активный журнал. Запустите мастер для восстановления.'] };
  const receipt = await readReceipt(context);
  const report = await verifyEntries(context, receipt?.entries ?? []);
  try {
    report.notices.push(await rollbackAvailable(context, receipt) ? 'Откат доступен' : 'Нет завершённой операции');
  } catch (error) {
    report.notices.push('Откат недоступен: ' + error.message);
  }
  return report;
}
