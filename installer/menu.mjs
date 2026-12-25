import { clientNames, discoverClients, findExecutable, pairKey } from './plan.mjs';
import { requireThat } from './state.mjs';

const names = { codex: 'Codex', cursor: 'Cursor', antigravity: 'Antigravity' };
const guides = {
  Codex: 'https://developers.openai.com/codex/cli/',
  Cursor: 'https://cursor.com/cli',
  Antigravity: 'https://antigravity.google/download',
  'T3 Code': 'https://t3.codes/',
  'GitHub CLI': 'https://cli.github.com/',
  Git: 'https://git-scm.com/downloads/linux',
  Python: 'https://www.python.org/downloads/',
  flock: 'Пакет util-linux в вашем дистрибутиве Linux',
};

export async function showTools({ clients, env }, write) {
  const tools = clientNames.map((id) => [names[id], clients.some((c) => c.client === id && c.executable)]);
  for (const [label, command] of [['T3 Code', 't3'], ['GitHub CLI', 'gh'], ['Git', 'git'],
    ['Python', 'python3'], ['flock', 'flock']]) {
    tools.push([label, Boolean(await findExecutable(command, env))]);
  }
  const missing = tools.filter(([, found]) => !found).map(([label]) => label);
  for (const [label, group] of [['Приложения', tools.slice(0, clientNames.length)], ['Инструменты', tools.slice(clientNames.length)]]) {
    const found = group.filter(([, ok]) => ok).map(([name]) => '✓ ' + name);
    write('  ' + label + '   ' + (found.join('   ') || '—'));
  }
  if (missing.length) write('  Не найдены в PATH   ' + missing.join(', '));
  write('  ? GitHub, MCP и делегирование · доступ в сессии не проверен');
  return missing;
}

function guide(missing, write) {
  write('\n  Установка инструментов');
  for (const name of missing) write('  □ ' + name + '  ' + guides[name]);
  write('  Для скиллов нужен хотя бы один клиент. Для полного набора нужны Python ≥ 3.10 и flock.');
  write('  Установите нужные программы по ссылкам. Они не входят в откат скиллов.');
  write('  GitHub → проверьте вход через gh auth status или доступ через интеграцию клиента.');
  write('  MCP → проверьте подключение серверов в клиенте. Для Codex используйте codex mcp list.');
  write('  Делегирование → проверьте доступные модели и разрешение запускать дочерних агентов.');
  write('  При изменении PATH перезапустите мастер в новом терминале.');
}

async function menu(items, ask, write, first = 0) {
  for (const [i, [, label]] of items.entries()) {
    write(`  ${i === first ? '❯' : ' '} ${i + 1}. ${label}${i === first ? '  [Enter]' : ''}`);
  }
  write('    0. Выйти');
  const answer = await ask('Действие: ');
  if (answer === '0') return 'exit';
  requireThat(answer !== null && (answer === '' || /^[1-9]$/.test(answer)), 'Выбор отменён');
  const item = items[answer === '' ? first : Number(answer) - 1];
  requireThat(item, 'Неверный номер действия');
  return item[0];
}

export async function mainMenu(context, options, receipt, interrupted, ask, write) {
  const installed = receipt?.entries.length ?? 0;
  for (;;) {
    write('\n┌─ KS Skills ' + context.release.manifest.release + ' ───────────────────────────');
    const missing = await showTools(context, write);
    if (installed) {
      const counts = clientNames.map((id) => {
        const entries = receipt.entries.filter((entry) => entry.client === id);
        return entries.length ? names[id] + ' ' + entries.length : null;
      });
      write('  Установлено   ' + counts.filter(Boolean).join(' · '));
    }
    if (interrupted) write('  Обнаружена прерванная операция.');
    write('└──────────────────────────────────────────');
    const destinations = installTargets(context.clients);
    const available = context.clients.some((c) => c.executable);
    const full = destinations.length > 0 && uniqueClients(destinations);
    const tools = ['tools', missing.length ? 'Как установить недостающие инструменты' : 'Как проверить доступы'];
    const actions = [
      ...(installed ? [['update', 'Обновить всё']] : full ?
        [['full', 'Установить полный набор · ' + context.release.components.size + ' скиллов']] : []),
      ...(available ? [['custom', installed ? 'Добавить или обновить выбранные скиллы' : 'Выбрать приложения и скиллы']] : []),
      ['verify', 'Проверить установку'], ['more', 'Дополнительные действия'], tools,
    ];
    if (!available) write('  Клиенты не найдены. Проверьте PATH или установите хотя бы один клиент.');
    if (available && !destinations.length) write('  Для указанной рабочей области клиент не найден. Выберите приложение вручную.');
    if (full && !installed && !interrupted) {
      const external = Object.keys(context.release.catalog).length;
      write('  Полный набор → ' + destinations.map((c) => names[c.client] + ' / ' + c.scope).join(', '));
      write('  В пакете ' + (context.release.components.size - external) + ' · из внешних источников ' + external);
    }
    const action = await menu(interrupted ? [['recover', 'Завершить прерванную операцию']] : actions,
      ask, write, !interrupted && !available ? actions.length - 1 : 0);
    if (action === 'tools') {
      guide(missing, write);
      if (await ask('Enter — проверить снова, 0 — выйти: ') !== '') return 'exit';
      context.clients = await discoverClients(context.env, options.roots);
      continue;
    }
    if (action !== 'more') return action;
    const extra = await menu([
      ['reinstall', 'Переустановить'], ['restore', 'Восстановить пропавшие файлы'],
      ['rollback', 'Откатить последнюю операцию'], ['back', 'Назад'],
    ], ask, write, 3);
    if (extra !== 'back') return extra;
  }
}

// A single checklist for all selected clients. Enter keeps the displayed selection.
async function checklist(title, items, label, checked, ask, write) {
  const selected = items.filter(checked);
  for (;;) {
    write('\n  ' + title);
    items.forEach((item, i) => write(`  ${checked(item) ? '☑' : '☐'} ${i + 1}. ${label(item)}`));
    const answer = await ask('Номера через пробел · * все' + (selected.length ? ' · Enter отмеченные' : '') + ' · 0 отмена: ');
    requireThat(answer !== null && answer !== '0', 'Выбор отменён');
    if (answer === '*') return items;
    if (answer === '' && selected.length) return selected;
    const numbers = answer.split(/[ ,]+/);
    if (numbers.every((n) => /^[1-9]\d*$/.test(n) && Number(n) <= items.length)) {
      return [...new Set(numbers)].map((n) => items[Number(n) - 1]);
    }
    write('Выберите хотя бы один номер из списка.');
  }
}

function installTargets(clients) {
  const available = clients.filter((c) => c.executable);
  const explicit = clients.filter((c) => c.scope !== 'user');
  return explicit.length ? explicit.filter((c) => c.executable) : available;
}

function uniqueClients(items) {
  return new Set(items.map((item) => item.client)).size === items.length;
}

export async function choose(action, context, receipt, ask, write) {
  const prior = receipt?.entries ?? [];
  if (action === 'update') return prior.map(({ client, scope, id }) => ({ client, scope, id }));
  const manage = action === 'restore' || action === 'reinstall';
  const targets = context.clients.filter((c) => c.executable);
  const defaults = installTargets(context.clients);
  const same = (c, p) => p.client === c.client && p.scope === c.scope;
  const available = targets.filter((c) => !manage || prior.some((p) => same(c, p)));
  requireThat(available.length, 'Нет доступных клиентов для этого действия');
  const initial = uniqueClients(defaults) ? defaults : [];
  let chosen = initial;
  if (action !== 'full') {
    for (;;) {
      chosen = await checklist('Приложения · одна область на клиент', available,
        (c) => names[c.client] + ' / ' + c.scope, (c) => initial.includes(c), ask, write);
      if (uniqueClients(chosen)) break;
      write('Выберите только одну область для каждого приложения.');
    }
  }
  requireThat(chosen.length, 'Клиенты для указанной рабочей области не найдены');
  const choices = chosen.flatMap((c) => {
    const ids = manage ? prior.filter((p) => same(c, p)).map((p) => p.id) : context.release.components.keys();
    return Array.from(ids, (id) => ({ client: c.client, scope: c.scope, id }));
  });
  if (action === 'full') return choices;
  const ids = [...new Set(choices.map((p) => p.id))];
  const installed = (id) => prior.filter((p) => p.id === id && chosen.some((c) => same(c, p))).length;
  const selected = await checklist('Скиллы · остальные сохранятся', ids, (id) => {
    const count = installed(id);
    return id + (context.release.catalog[id] ? ' · внешний' : '') +
      (count ? ` · установлен в ${count} из ${chosen.length}` : '');
  }, (id) => manage || installed(id) === chosen.length, ask, write);
  return choices.filter((p) => selected.includes(p.id));
}

export function displayPlan(plan, changes, write, detailed = false) {
  const previous = new Map((plan.before?.entries ?? []).map((entry) => [pairKey(entry), entry]));
  const next = new Map(plan.after.map((entry) => [pairKey(entry), entry]));
  if (plan.included?.length) write('  Связанные скиллы в плане  ' + plan.included.join(', '));
  const groups = new Map();
  for (const key of changes) {
    const entry = next.get(key) ?? previous.get(key);
    const group = names[entry.client] + ' / ' + entry.scope;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(entry.id);
    if (detailed) {
      write(`  ${key}  ${previous.get(key)?.version ?? '—'} → ${next.get(key)?.version ?? '—'}`);
      if (entry.requires.length) write('    Требуются ' + entry.requires.map((dep) => dep.id + '@' + dep.version).join(', '));
    }
  }
  for (const [group, ids] of groups) {
    write(`  ${group} · ${ids.length} ${ids.length <= 8 ? '· ' + ids.join(', ') : 'скиллов'}`);
  }
  const files = { создать: 0, заменить: 0, удалить: 0 };
  for (const op of plan.operations) {
    const operation = !op.before ? 'создать' : !op.after ? 'удалить' : 'заменить';
    files[operation]++;
    if (detailed || operation === 'удалить' && plan.action !== 'rollback') {
      write(`  ${operation} ${op.path} (${op.before?.mode ?? '—'} → ${op.after?.mode ?? '—'})`);
    }
  }
  write('  Файлы  ' + Object.entries(files).map(([key, count]) => key + ' ' + count).join(' · '));
  write('  Доступен откат последней операции со скиллами.');
}
