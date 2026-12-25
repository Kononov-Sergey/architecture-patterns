#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { checkLocal, clientNames, discoverClients, buildPlan, pairKey } from './plan.mjs';
import { loadRelease, prepareSelection } from './release.mjs';
import { Conflict, digest, encode, requireThat, rootIdentities, withLocks } from './state.mjs';
import { applyPlan, hasJournal, planRollback, readReceipt, readRecovery, recover } from './transaction.mjs';
import { verifyEntries, verifyInstallation } from './verify.mjs';

const actions = [
  ['install', 'Установить'], ['update', 'Обновить выборочно'], ['reinstall', 'Переустановить'],
  ['verify', 'Проверить'], ['restore', 'Восстановить пропавшее'], ['recover', 'Завершить прерванную операцию'],
  ['rollback', 'Откатить'],
];

function parseArgs(argv) {
  const roots = [];
  let verify = false;
  let localRoot;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === 'verify' && i === 0) {
      verify = true;
    } else if (arg === '--local-external' && !verify && localRoot === undefined) {
      const path = argv[++i];
      if (!path || path.startsWith('--')) throw new Error('Укажите каталог после --local-external');
      localRoot = resolve(path);
    } else if (arg === '--workspace' || arg === '--legacy-workspace') {
      const match = /^(codex|cursor|antigravity)=(\/.+)$/.exec(argv[++i] ?? '');
      const scope = arg.slice(2);
      if (!match || (scope === 'legacy-workspace' && match[1] !== 'antigravity') ||
        roots.some((root) => root.client === match[1] && root.scope === scope)) {
        throw new Error('Укажите один корень для клиента и области: ' + arg);
      }
      roots.push({ client: match[1], root: match[2], scope });
    } else {
      throw new Error('Неизвестный аргумент: ' + arg);
    }
  }
  return { roots, verify, localRoot };
}

function outputReport(report, io) {
  for (const notice of report.notices) io.stdout.write(notice + '\n');
  for (const problem of report.problems) io.stderr.write(problem + '\n');
  if (!report.problems.length) io.stdout.write('Проверка пройдена.\n');
  return report.problems.length ? 1 : 0;
}

async function diagnose(context, io) {
  return withLocks(context.home, context.lockRoots, 'shared',
    async () => outputReport(await verifyInstallation(context), io));
}

async function select(action, receipt, context, ask, write) {
  const { release, clients } = context;
  const prior = new Map((receipt?.entries ?? []).map((entry) => [pairKey(entry), entry]));
  const choices = [];
  if (action === 'install') {
    for (const client of clients.filter(({ executable }) => executable)) {
      for (const component of release.components.values()) {
        const installed = prior.get(pairKey({ ...client, id: component.id }));
        if (installed && installed.scope !== client.scope) continue;
        choices.push({ client: client.client, scope: client.scope, id: component.id, installed: Boolean(installed) });
      }
    }
  } else {
    for (const entry of prior.values()) choices.push({ client: entry.client, scope: entry.scope, id: entry.id, installed: true });
  }
  requireThat(choices.length, 'Нет доступных компонентов для действия');
  const defaults = [];
  for (const [index, choice] of choices.entries()) {
    write(`${index + 1}. ${choice.client} / ${choice.scope} / ${choice.id}${choice.installed ? ' (установлен)' : ' (новый)'}`);
    if (choice.installed) defaults.push(index + 1);
  }
  const answer = await ask('Номера через пробел' + (defaults.length ? ' [' + defaults.join(' ') + ']' : '') + ': ');
  requireThat(answer !== null && (answer || defaults.length), 'Выбор отменён');
  const indices = answer ? answer.split(/[ ,]+/).map(Number) : defaults;
  requireThat(indices.every((i) => Number.isSafeInteger(i) && i > 0 && i <= choices.length) &&
    new Set(indices).size === indices.length, 'Некорректный выбор');
  return indices.map((i) => choices[i - 1]);
}

function changedPairs(plan) {
  const prior = new Map((plan.before?.entries ?? []).map((entry) => [pairKey(entry), digest(encode(entry))]));
  return new Set([...plan.operations.map((op) => op.key), ...plan.after.filter((entry) =>
    prior.get(pairKey(entry)) !== digest(encode(entry))).map(pairKey)]);
}

function emptyPlan(plan) {
  return changedPairs(plan).size === 0;
}

function displayPlan(plan, write) {
  write(`Действие ${plan.action}${plan.version ? ', выпуск ' + plan.version : ''}`);
  const previous = new Map((plan.before?.entries ?? []).map((entry) => [pairKey(entry), entry.version]));
  const selected = changedPairs(plan);
  for (const entry of plan.after) {
    if (!selected.has(pairKey(entry))) continue;
    write(`${pairKey(entry)}: ${previous.get(pairKey(entry)) ?? 'нет'} → ${entry.version}; зависимости: ` +
      (entry.requires.map((dep) => dep.id + '@' + dep.version).join(', ') || 'нет'));
  }
  for (const op of plan.operations) {
    const operation = !op.before ? 'создать' : !op.after ? 'удалить' : 'заменить';
    write(`${operation} ${op.path} (${op.before?.mode ?? 'нет'} → ${op.after?.mode ?? 'нет'})`);
  }
  write('Снимок сохранит предыдущие управляемые байты и режимы. Доступен откат последней операции.');
}

function planHash(plan) {
  const { prepared, ...value } = plan;
  return digest(encode(value));
}

async function wizard(context, options, io) {
  requireThat(io.stdin.isTTY && io.stdout.isTTY, 'Для мастера нужен интерактивный терминал');
  const input = createInterface({ input: io.stdin, output: io.stdout, terminal: true });
  const lines = input[Symbol.asyncIterator]();
  const write = (value) => io.stdout.write(value + '\n');
  const ask = async (prompt) => {
    io.stdout.write(prompt);
    const line = await lines.next();
    return line.done ? null : line.value.trim();
  };
  const confirm = async (text) => requireThat((await ask(text + ' [y/N] '))?.toLowerCase() === 'y', 'Отменено');
  try {
    write('KS Skills ' + context.release.manifest.release);
    write('Клиенты: ' + clientNames.map((name) => name +
      (context.clients.some((c) => c.client === name && c.executable) ? ' ✓' : ' — недоступен')).join(', '));
    if (await hasJournal(context.home)) write('Обнаружена прерванная операция.');
    actions.forEach(([, label], i) => write(`${i + 1}. ${label}`));
    const answer = await ask('Действие: ');
    const action = actions[Number(answer) - 1]?.[0];
    requireThat(action, 'Выбор отменён');
    if (action === 'verify') return diagnose(context, io);
    if (action === 'recover') {
      const roots = await rootIdentities(context.home, context.lockRoots);
      const displayed = await readRecovery(context);
      if (!displayed) {
        write('Активного журнала нет.');
        return 0;
      }
      await confirm(displayed.committed ? 'Завершить уборку зафиксированной операции?' : 'Вернуть прежнее состояние?');
      await withLocks(context.home, context.lockRoots, 'exclusive', async (lockedRoots) => {
        requireThat(digest(encode(roots)) === digest(encode(lockedRoots)), 'Корень изменился');
        const current = await readRecovery(context);
        requireThat(current && digest(encode(current)) === digest(encode(displayed)),
          'Состояние изменилось. Запустите мастер для нового подтверждения.');
        await recover(context, current);
      });
      write('Восстановление завершено.');
      return 0;
    }
    requireThat(!await hasJournal(context.home), 'Сначала завершите прерванную операцию');
    const receipt = await readReceipt(context);
    const selection = action === 'rollback' ? [] : await select(action, receipt, context, ask, write);
    const makePlan = async (prior, prepared) => action === 'rollback' ? planRollback(context, prior) :
      buildPlan({ ...context, action, selection, receipt: prior, prepared });
    let roots = await rootIdentities(context.home, context.lockRoots);
    let plan = await makePlan(receipt);
    let prepared = plan.prepared ?? new Map();
    const staged = new Set();
    async function prepareMissing(candidate) {
      const missing = candidate.needed.filter((id) => !staged.has(id));
      if (!missing.length) return candidate;
      const remote = missing.filter((id) => context.release.catalog[id]);
      let allowDownload = false;
      if (remote.length && options.localRoot === undefined) {
        for (const id of remote) {
          const source = context.release.catalog[id];
          write(id + ': ' + source.repository + '@' + source.revision);
        }
        await confirm('Разрешить загрузку внешних материалов?');
        allowDownload = true;
      }
      const materials = await prepareSelection(context.release, missing,
        { home: context.home, localRoot: options.localRoot, allowDownload });
      for (const [key, bytes] of materials) prepared.set(key, bytes);
      for (const id of missing) staged.add(id);
      return makePlan(candidate.before, prepared);
    }
    plan = await prepareMissing(plan);
    if (emptyPlan(plan)) {
      write('Изменений нет.');
      return 0;
    }
    while (true) {
      displayPlan(plan, write);
      if (plan.downgrades.length) await confirm('Разрешить понижение версии ' + plan.downgrades.join(', ') + '?');
      await confirm('Применить этот план?');
      const current = await withLocks(context.home, context.lockRoots, 'exclusive', async (lockedRoots) => {
        requireThat(!await hasJournal(context.home), 'Сначала завершите прерванную операцию');
        context.clients = await discoverClients(context.env, options.roots);
        const recomputed = await makePlan(await readReceipt(context), prepared);
        if (planHash(recomputed) !== planHash(plan) || digest(encode(lockedRoots)) !== digest(encode(roots))) {
          return { plan: recomputed, roots: lockedRoots };
        }
        const affected = changedPairs(plan);
        const includeDependencies = (entry) => {
          for (const dependency of entry.requires) {
            const key = pairKey({ client: entry.client, id: dependency.id });
            if (affected.has(key)) continue;
            affected.add(key);
            includeDependencies(plan.after.find((other) => pairKey(other) === key));
          }
        };
        for (const entry of plan.after.filter((entry) => affected.has(pairKey(entry)))) includeDependencies(entry);
        await applyPlan(context, plan, prepared, async () => {
          if (action === 'rollback') return;
          const report = await verifyEntries(context, plan.after, affected);
          for (const notice of report.notices) write(notice);
          requireThat(!report.problems.length, report.problems.join('\n'));
        });
        return null;
      });
      if (!current) break;
      write('Состояние изменилось. Требуется новое подтверждение.');
      roots = current.roots;
      plan = await prepareMissing(current.plan);
      if (emptyPlan(plan)) {
        write('Изменений нет.');
        return 0;
      }
      if (action === 'rollback') prepared = plan.prepared;
    }
    write('Готово.');
    return 0;
  } finally {
    input.close();
  }
}

export async function main(argv = process.argv.slice(2), env = process.env,
  io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }) {
  const verification = argv[0] === 'verify';
  try {
    const options = parseArgs(argv);
    if (process.platform !== 'linux') throw new Error('Требуется Linux');
    let release;
    try {
      release = await loadRelease();
    } catch (error) {
      throw new Error('Выпуск не прошёл проверку: ' + error.message);
    }
    const clients = await discoverClients(env, options.roots);
    const home = env.HOME;
    const lockRoots = options.roots.map(({ root }) => root);
    for (const path of [home, ...lockRoots]) await checkLocal(path);
    const context = { home, clients, release, env, lockRoots };
    if (options.verify) return await diagnose(context, io);
    return await wizard(context, options, io);
  } catch (error) {
    io.stderr.write(error.message + '\n');
    return error instanceof Conflict ? (verification ? 1 : 3) : 2;
  }
}

if (process.argv[1]) {
  const { realpath } = await import('node:fs/promises');
  if (await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
}
