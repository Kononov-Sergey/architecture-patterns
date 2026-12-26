#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { checkLocal, discoverClients, buildPlan, pairKey } from './plan.mjs';
import { loadRelease, prepareSelection } from './release.mjs';
import { Conflict, adoptLegacyHome, digest, encode, requireThat, rootIdentities, withLocks } from './state.mjs';
import { applyPlan, hasJournal, planRollback, readReceipt, readRecovery, recover } from './transaction.mjs';
import { verifyEntries, verifyInstallation } from './verify.mjs';
import { choose, displayPlan, mainMenu, showTools } from './menu.mjs';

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

async function diagnose(context, io, toolsShown = false) {
  if (!toolsShown) await showTools(context, (value) => io.stdout.write(value + '\n'));
  return withLocks(context.home, context.lockRoots, 'exclusive', async () => {
    await adoptLegacyHome(context.home, context.lockRoots);
    return outputReport(await verifyInstallation(context), io);
  });
}

function changedPairs(plan) {
  const prior = new Map((plan.before?.entries ?? []).map((entry) => [pairKey(entry), entry]));
  const changed = new Set(plan.operations.map((op) => op.key));
  for (const entry of plan.after) {
    const key = pairKey(entry);
    if (JSON.stringify(prior.get(key)) !== JSON.stringify(entry)) changed.add(key);
    prior.delete(key);
  }
  return new Set([...changed, ...prior.keys()]);
}

function emptyPlan(plan) {
  return changedPairs(plan).size === 0;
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
    const interrupted = await withLocks(context.home, context.lockRoots, 'exclusive',
      async () => hasJournal(context.home, context.lockRoots));
    const receipt = interrupted ? null : await withLocks(context.home, context.lockRoots, 'exclusive',
      async () => readReceipt(context));
    const choice = await mainMenu(context, options, receipt, interrupted, ask, write);
    if (choice === 'exit') return 0;
    const action = choice === 'full' || choice === 'custom' ?
      (receipt?.entries.length ? 'update' : 'install') : choice;
    if (action === 'verify') return diagnose(context, io, true);
    if (action === 'recover') {
      const displayedState = await withLocks(context.home, context.lockRoots, 'exclusive', async () => ({
        roots: await rootIdentities(context.home, context.lockRoots),
        recovery: await readRecovery(context),
      }));
      const roots = displayedState.roots;
      const displayed = displayedState.recovery;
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
    await withLocks(context.home, context.lockRoots, 'exclusive', async () => {
      requireThat(!await hasJournal(context.home, context.lockRoots), 'Сначала завершите прерванную операцию');
    });
    const selection = action === 'rollback' ? [] : await choose(choice, context, receipt, ask, write);
    const makePlan = async (prior, prepared) => action === 'rollback' ? planRollback(context, prior) :
      buildPlan({ ...context, action, selection, receipt: prior, prepared });
    let roots = await rootIdentities(context.home, context.lockRoots);
    write('Проверяем файлы и зависимости…');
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
      write('Готовим скиллы · ' + missing.length);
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
      write(action === 'rollback' ? 'Возврат к предыдущему состоянию' : 'План изменений · ' + plan.version);
      displayPlan(plan, changedPairs(plan), write);
      if (plan.downgrades.length) await confirm('Разрешить понижение версии ' + plan.downgrades.join(', ') + '?');
      const answer = await ask('Подробности — d. Применить этот план? [y/N] ');
      if (answer?.toLowerCase() === 'd') {
        displayPlan(plan, changedPairs(plan), write, true);
        await confirm('Применить этот план?');
      } else {
        requireThat(answer?.toLowerCase() === 'y', 'Отменено');
      }
      write('Проверяем состояние перед записью…');
      const current = await withLocks(context.home, context.lockRoots, 'exclusive', async (lockedRoots) => {
        requireThat(!await hasJournal(context.home, context.lockRoots), 'Сначала завершите прерванную операцию');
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
        write(action === 'rollback' ? 'Возвращаем предыдущие файлы…' : 'Сохраняем снимок и применяем изменения…');
        await applyPlan(context, plan, prepared, async () => {
          if (action === 'rollback') return;
          write('Проверяем установленные скиллы…');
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
    write(action === 'rollback' ? 'Откат выполнен.' : 'Готово. Файлы проверены.');
    write('Откройте новую сессию агента и проверьте доступность скиллов.');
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
    await withLocks(home, lockRoots, 'exclusive', async () => {
      await adoptLegacyHome(home, lockRoots);
    });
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
