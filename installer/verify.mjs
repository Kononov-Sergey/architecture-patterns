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
    notices.push(entry.client + ' ' + entry.id + '@' + entry.version + ': ' +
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
      if (file.path === 'SKILL.md') {
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
        const name = /^name:[ \t]*(.*)$/m.exec(frontmatter ?? '')?.[1].trim().replace(/^(['"])(.*?)\1$/, '$2');
        const description = /^description:[ \t]*([^\r\n]*)/m.exec(frontmatter ?? '')?.[1].trim();
        if (name !== entry.id || !description) problems.push(path + ': неверные метаданные скилла');
      }
      const parsed = parseMarkdown(markdown);
      for (const link of parsed.links ?? []) {
        const href = typeof link === 'string' ? link : link.dest;
        if (!href || href.startsWith('#') || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(href)) continue;
        const target = resolve(dirname(path), decodeURIComponent(href.split(/[?#]/)[0]));
        if (within(componentRoot, target) && !files.has(relative(componentRoot, target)) &&
          ![...files].some((name) => name.startsWith(relative(componentRoot, target) + '/'))) {
          problems.push(path + ': отсутствует цель ссылки ' + href);
        } else if (!within(componentRoot, target) && within(dirname(componentRoot), target)) {
          const neighbor = relative(dirname(componentRoot), target).split('/')[0];
          if (!entries.some((other) => other.id === neighbor && other.client === entry.client && other.root === entry.root)) {
            notices.push(path + ': соседний компонент не установлен: ' + neighbor);
          }
        }
      }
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
  if (await hasJournal(context.home)) return { notices: [], problems: ['Есть активный журнал. Запустите мастер для восстановления.'] };
  const receipt = await readReceipt(context);
  const report = await verifyEntries(context, receipt?.entries ?? []);
  try {
    report.notices.push(await rollbackAvailable(context, receipt) ? 'Откат доступен' : 'Нет завершённой операции');
  } catch (error) {
    report.notices.push('Откат недоступен: ' + error.message);
  }
  return report;
}
