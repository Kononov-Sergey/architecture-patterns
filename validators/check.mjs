#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';

const SKILL_NAME = 'architecture-patterns';
const WEBHOOK_TOPIC = 'duplicate-integrations';
const WEBHOOK_PATTERN = 'webhook-inbox.md';
const WEBHOOK_SOURCE = 'webhook-inbox';
const CONSTRAINT_HEADING = /огранич|limit|constraint|caveat/i;
const REQUIRED_SKILL_POINTERS = ['README.md', 'references/graph.json', 'references/primary-sources.md'];
const SKIPPED_DIRS = new Set(['node_modules', '.git']);

const markdownParser = new MarkdownIt('commonmark');
// CommonMark parses all URI schemes as links; keep them in the token stream so
// disallowed schemes (e.g. javascript:, file:, data:) are explicitly rejected.
markdownParser.validateLink = () => true;

export function defaultSkillRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(errors, category, file, detail, reason) {
  errors.push({ category, file, detail, reason });
}

function formatError(error) {
  return `${error.category} ${error.file}: ${error.detail} — ${error.reason}`;
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function relFromRoot(root, abs) {
  const rel = path.relative(root, abs);
  return rel === '' ? '.' : toPosix(rel);
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function containedRealDir(root, dir) {
  const realRoot = safeRealpath(root);
  const realDir = safeRealpath(dir);
  return Boolean(realRoot && realDir && isInside(realRoot, realDir));
}

function hasWhitespace(value) {
  return /\s/.test(value);
}

function isAbsoluteLocal(target) {
  return path.isAbsolute(target) || /^[a-zA-Z]:[\\/]/.test(target) || target.startsWith('\\\\');
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function readText(abs) {
  return fs.readFileSync(abs, 'utf8');
}

function safeRealpath(abs) {
  try {
    return fs.realpathSync(abs);
  } catch {
    return null;
  }
}

function statSafe(abs) {
  try {
    return fs.statSync(abs);
  } catch {
    return null;
  }
}

function lstatSafe(abs) {
  try {
    return fs.lstatSync(abs);
  } catch {
    return null;
  }
}

function isRegularFile(abs) {
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) return fs.statSync(abs).isFile();
    return lst.isFile();
  } catch {
    return false;
  }
}

export function resolveSkillRoot({ argv = process.argv.slice(2), env = process.env, cwd = process.cwd() } = {}) {
  let rootArg;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        return { ok: false, code: 2, message: 'LAUNCH --root: missing value — укажите каталог скилла' };
      }
      rootArg = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      rootArg = arg.slice('--root='.length);
      continue;
    }
    rest.push(arg);
  }
  if (rest.length > 0) {
    return { ok: false, code: 2, message: `LAUNCH ${rest[0]}: unknown argument — неизвестный параметр запуска` };
  }

  let chosen;
  let source;
  if (rootArg !== undefined) {
    chosen = rootArg;
    source = '--root';
  } else if (Object.hasOwn(env, 'ARCHITECTURE_PATTERNS_ROOT')) {
    chosen = env.ARCHITECTURE_PATTERNS_ROOT;
    source = 'ARCHITECTURE_PATTERNS_ROOT';
  } else {
    chosen = defaultSkillRoot();
    source = 'default';
  }

  if (typeof chosen !== 'string' || chosen.trim() === '') {
    return { ok: false, code: 2, message: `LAUNCH ${source}: empty root — корень скилла пуст` };
  }

  const resolved = source === 'default' ? chosen : path.resolve(cwd, chosen);
  const st = statSafe(resolved);
  if (!st) {
    return { ok: false, code: 2, message: `LAUNCH ${source}: ${resolved} — корень недоступен` };
  }
  const real = safeRealpath(resolved);
  if (!real) {
    return { ok: false, code: 2, message: `LAUNCH ${source}: ${resolved} — корень недоступен` };
  }
  const realStat = statSafe(real);
  if (!realStat || !realStat.isDirectory()) {
    return { ok: false, code: 2, message: `LAUNCH ${source}: ${resolved} — корень должен быть каталогом` };
  }
  return { ok: true, root: real, source };
}

function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { ok: false, reason: 'нет YAML frontmatter' };
  }
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    return { ok: false, reason: 'frontmatter не закрыт' };
  }
  const raw = match[1];
  const body = match[2];
  const fields = {};
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) return { ok: false, reason: `непонятная строка frontmatter: ${line}` };
    const key = kv[1];
    let value = kv[2];
    const rawValue = value;
    if (value === '>' || value === '|') {
      const folded = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) {
        i += 1;
        folded.push(lines[i].replace(/^\s+/, ''));
      }
      value = folded.join(value === '>' ? ' ' : '\n').trim();
    } else if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    } else if ((key === 'name' || key === 'description') && /^[[{]/.test(rawValue.trim())) {
      return { ok: false, reason: `${key} должен быть простой строкой` };
    }
    fields[key] = value;
  }
  return { ok: true, fields, body };
}

export function parseMarkdown(source) {
  const tokens = markdownParser.parse(source, {});
  const links = [];
  const sections = [];
  const openSections = [];
  const visibleBlocks = [];
  const proseBlocks = [];
  const inlineCodes = [];

  let inHeading = false;
  let currentHeading = null;

  for (const token of tokens) {
    if (token.type === 'heading_open') {
      inHeading = true;
      const level = Number(token.tag.slice(1));
      if (token.level === 0) {
        while (openSections.length > 0 && openSections[openSections.length - 1].level >= level) {
          openSections.pop();
        }
        currentHeading = { level, title: '', proseBlocks: [] };
        sections.push(currentHeading);
        openSections.push(currentHeading);
      } else {
        currentHeading = null;
      }
      continue;
    }
    if (token.type === 'heading_close') {
      inHeading = false;
      currentHeading = null;
      continue;
    }
    if (token.type !== 'inline' || !token.children) {
      continue;
    }

    const textParts = [];
    for (const child of token.children) {
      if (child.type === 'link_open') {
        links.push({ kind: 'link', dest: child.attrGet('href') ?? '' });
      } else if (child.type === 'image') {
        links.push({ kind: 'image', dest: child.attrGet('src') ?? '' });
      } else if (child.type === 'code_inline') {
        inlineCodes.push(child.content);
      } else if (child.type === 'text' || child.type === 'text_special') {
        textParts.push(child.content);
      } else if (child.type === 'softbreak' || child.type === 'hardbreak') {
        textParts.push('\n');
      }
    }

    const blockText = textParts.join('');
    const hasText = blockText.trim().length > 0;
    if (hasText) {
      visibleBlocks.push(blockText);
    }
    if (inHeading) {
      if (currentHeading) {
        currentHeading.title = blockText.trim();
      }
    } else if (hasText) {
      proseBlocks.push(blockText);
      for (const section of openSections) {
        section.proseBlocks.push(blockText);
      }
    }
  }

  return {
    links,
    headings: sections.map(({ level, title, proseBlocks: sectionProse }) => ({
      level,
      title,
      proseText: sectionProse.join('\n').trim(),
    })),
    visibleText: visibleBlocks.join('\n').trim(),
    proseText: proseBlocks.join('\n').trim(),
    inlineCodes,
  };
}

function createDocumentStore(root) {
  const skillPath = path.join(root, 'SKILL.md');
  const skillReal = isRegularFile(skillPath) ? safeRealpath(skillPath) : null;
  const docs = new Map();
  let skillCache = null;

  function getSkill() {
    if (skillCache !== null) return skillCache;
    if (!skillReal || !isInside(root, skillReal)) return null;
    const raw = readText(skillReal);
    const frontmatter = parseFrontmatter(raw);
    const doc = parseMarkdown(frontmatter.ok ? frontmatter.body : raw);
    docs.set(skillReal, doc);
    skillCache = { frontmatter, doc };
    return skillCache;
  }

  function getDoc(abs) {
    const key = safeRealpath(abs);
    if (!key || !isInside(root, key)) {
      throw new Error(`file outside skill root: ${abs}`);
    }
    if (docs.has(key)) return docs.get(key);
    if (skillReal && key === skillReal) {
      return getSkill().doc;
    }
    const doc = parseMarkdown(readText(key));
    docs.set(key, doc);
    return doc;
  }

  return { getSkill, getDoc };
}

function hasToken(haystack, token) {
  let idx = 0;
  while ((idx = haystack.indexOf(token, idx)) !== -1) {
    const before = idx === 0 ? '' : haystack[idx - 1];
    const after = haystack[idx + token.length] || '';
    const beforeOk = !before || !/[A-Za-z0-9_/-]/.test(before);
    const afterOk = !after || !/[A-Za-z0-9_/-]/.test(after);
    if (beforeOk && afterOk) return true;
    idx += 1;
  }
  return false;
}

function splitDest(dest) {
  const hash = dest.indexOf('#');
  const query = dest.indexOf('?');
  let cut = dest.length;
  if (hash >= 0) cut = Math.min(cut, hash);
  if (query >= 0) cut = Math.min(cut, query);
  return {
    pathPart: dest.slice(0, cut),
    fragment: hash >= 0 ? dest.slice(hash) : '',
  };
}

function classifyDest(dest) {
  if (dest === '') return { type: 'empty' };
  const { pathPart } = splitDest(dest);
  if (isAbsoluteLocal(pathPart)) return { type: 'local', dest };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) {
    const scheme = dest.slice(0, dest.indexOf(':')).toLowerCase();
    if (scheme === 'http' || scheme === 'https') return { type: 'http', dest };
    if (scheme === 'mailto') return { type: 'mailto', dest };
    return { type: 'scheme', dest, scheme };
  }
  if (dest.startsWith('#')) return { type: 'anchor', dest };
  return { type: 'local', dest };
}

function validateHttpUrlReason(url) {
  if (hasWhitespace(url)) return 'URL содержит пробельные символы';
  if (!/^https?:\/\//i.test(url)) return 'ожидался абсолютный HTTP(S) URL';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'ожидался абсолютный HTTP(S) URL';
    }
    if (!parsed.host) return 'у URL нет хоста';
    return null;
  } catch {
    return 'URL синтаксически некорректен';
  }
}

function checkHttpUrl(url, errors, file, detail) {
  const reason = validateHttpUrlReason(url);
  if (reason) {
    fail(errors, 'URL', file, detail, reason);
    return false;
  }
  return true;
}

function resolveLocalTarget({ root, fromFile, dest, errors, category }) {
  const file = relFromRoot(root, fromFile);
  if (dest === '') {
    fail(errors, category, file, '(empty)', 'пустое назначение ссылки');
    return null;
  }
  const { pathPart } = splitDest(dest);
  if (pathPart === '') return safeRealpath(fromFile) || fromFile;
  const decodedPath = safeDecodeUri(pathPart);
  if (decodedPath === null) {
    fail(errors, category, file, dest, 'некорректное percent-кодирование пути');
    return null;
  }
  if (isAbsoluteLocal(decodedPath)) {
    fail(errors, category, file, dest, 'абсолютный локальный путь запрещён');
    return null;
  }
  const joined = path.resolve(path.dirname(fromFile), decodedPath);
  if (!isInside(root, joined)) {
    fail(errors, category, file, dest, 'цель выходит за корень скилла');
    return null;
  }
  const real = safeRealpath(joined);
  if (!real) {
    fail(errors, category, file, dest, 'цель ссылки не существует');
    return null;
  }
  if (!isInside(root, real)) {
    fail(errors, category, file, dest, 'симлинк выходит за корень скилла');
    return null;
  }
  const st = statSafe(real);
  if (!st || !st.isFile()) {
    fail(errors, category, file, dest, 'цель не является файлом');
    return null;
  }
  return real;
}

function linkMatchesPointer(dest, pointer) {
  if (!dest || classifyDest(dest).type !== 'local') return false;
  const { pathPart } = splitDest(dest);
  const decoded = safeDecodeUri(pathPart);
  if (decoded === null) return false;
  return decoded.replace(/^\.\//, '') === pointer;
}

function skillHasPointer(doc, pointer) {
  if (hasToken(doc.visibleText, pointer)) return true;
  if (doc.inlineCodes.some((code) => hasToken(code, pointer))) return true;
  return doc.links.some((link) => link.kind === 'link' && linkMatchesPointer(link.dest, pointer));
}

function collectMentionedReferenceFiles(doc) {
  const found = new Set();
  const re = /(?<![A-Za-z0-9_/-])references\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+/g;
  const scan = (text) => {
    for (const match of text.matchAll(re)) {
      found.add(match[0]);
    }
  };
  scan(doc.visibleText);
  for (const code of doc.inlineCodes) scan(code);
  for (const link of doc.links) {
    if (link.kind !== 'link' || classifyDest(link.dest).type !== 'local') continue;
    const { pathPart } = splitDest(link.dest);
    const decoded = safeDecodeUri(pathPart);
    if (decoded) scan(decoded.replace(/^\.\//, ''));
  }
  return found;
}

function listMarkdown(dir) {
  if (!statSafe(dir)?.isDirectory()) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith('.md') && isRegularFile(abs)) {
        out.push(toPosix(path.relative(dir, abs)));
      }
    }
  };
  walk(dir);
  return out.sort();
}

function markdownFiles(root) {
  const files = [];
  for (const name of ['SKILL.md', 'README.md']) {
    const abs = path.join(root, name);
    const real = safeRealpath(abs);
    if (real && isInside(root, real) && isRegularFile(abs)) files.push(abs);
  }
  const visitedDirs = new Set();
  const walk = (dir) => {
    const realDir = safeRealpath(dir);
    if (!realDir || !isInside(root, realDir) || !statSafe(realDir)?.isDirectory()) return;
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const real = safeRealpath(abs);
        if (!real || !isInside(root, real)) continue;
      }
      if (entry.isDirectory() || (entry.isSymbolicLink() && statSafe(abs)?.isDirectory())) walk(abs);
      else if (entry.name.endsWith('.md') && isRegularFile(abs)) files.push(abs);
    }
  };
  walk(path.join(root, 'references'));
  return files;
}

function checkSkill(root, store, errors) {
  const skill = store.getSkill();
  if (!skill) {
    const skillPath = path.join(root, 'SKILL.md');
    fail(errors, 'SKILL', 'SKILL.md', 'file', lstatSafe(skillPath) ? 'симлинк выходит за корень скилла или недопустимый файл' : 'файл отсутствует');
    return null;
  }
  const { frontmatter, doc } = skill;
  if (!frontmatter.ok) {
    fail(errors, 'SKILL', 'SKILL.md', 'frontmatter', frontmatter.reason);
    return null;
  }
  if (frontmatter.fields.name !== SKILL_NAME) {
    fail(errors, 'SKILL', 'SKILL.md', 'name', `ожидалось имя ${SKILL_NAME}`);
  }
  if (!frontmatter.fields.description || !String(frontmatter.fields.description).trim()) {
    fail(errors, 'SKILL', 'SKILL.md', 'description', 'описание пусто');
  }
  if (!frontmatter.body.trim()) {
    fail(errors, 'SKILL', 'SKILL.md', 'body', 'тело документа пусто');
  }
  for (const pointer of REQUIRED_SKILL_POINTERS) {
    if (!skillHasPointer(doc, pointer)) {
      fail(errors, 'SKILL', 'SKILL.md', pointer, 'нет структурного указателя в теле');
    }
    const abs = path.join(root, pointer);
    const real = safeRealpath(abs);
    if (!real || !isInside(root, real) || !statSafe(real)?.isFile()) {
      fail(errors, 'SKILL', 'SKILL.md', pointer, 'упомянутый файл отсутствует внутри корня');
    }
  }
  for (const mentioned of collectMentionedReferenceFiles(doc)) {
    const abs = path.join(root, mentioned);
    const real = safeRealpath(abs);
    if (!real || !isInside(root, real) || !statSafe(real)?.isFile()) {
      fail(errors, 'SKILL', 'SKILL.md', mentioned, 'упомянутый файл отсутствует внутри корня');
    }
  }
  return skill;
}

function loadGraph(root, errors) {
  const graphPath = path.join(root, 'references', 'graph.json');
  const graphReal = isRegularFile(graphPath) ? safeRealpath(graphPath) : null;
  if (!graphReal || !isInside(root, graphReal)) {
    fail(errors, 'GRAPH', 'references/graph.json', 'file', lstatSafe(graphPath) ? 'симлинк выходит за корень скилла или недопустимый файл' : 'файл отсутствует');
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readText(graphReal));
  } catch {
    fail(errors, 'GRAPH', 'references/graph.json', 'json', 'некорректный JSON');
    return null;
  }
  if (!isPlainObject(parsed)) {
    fail(errors, 'GRAPH', 'references/graph.json', 'root', 'корень JSON должен быть объектом');
    return null;
  }
  return parsed;
}

function checkGraph(root, graph, store, errors) {
  if (!isPlainObject(graph.topics) || Object.keys(graph.topics).length === 0) {
    fail(errors, 'GRAPH', 'references/graph.json', 'topics', 'нужен непустой объект тем');
  }
  if (!isPlainObject(graph.sources) || Object.keys(graph.sources).length === 0) {
    fail(errors, 'GRAPH', 'references/graph.json', 'sources', 'нужен непустой объект источников');
  }
  if (!isPlainObject(graph.topics) || !isPlainObject(graph.sources)) return { notes: new Map() };

  const notesDir = path.join(root, 'references', 'notes');
  if (!containedRealDir(root, notesDir)) {
    fail(errors, 'GRAPH', 'references/notes', 'notes', 'каталог карточек выходит за корень скилла');
  }
  const notesOnDisk = new Set(containedRealDir(root, notesDir) ? listMarkdown(notesDir) : []);
  const notesInGraph = new Map();

  for (const [id, source] of Object.entries(graph.sources)) {
    if (!isPlainObject(source)) {
      fail(errors, 'GRAPH', 'references/graph.json', id, 'источник должен быть объектом');
      continue;
    }
    if (!source.title || !String(source.title).trim()) {
      fail(errors, 'GRAPH', 'references/graph.json', `${id}.title`, 'пустой title');
    }
    if (typeof source.url !== 'string') {
      fail(errors, 'GRAPH', 'references/graph.json', `${id}.url`, 'url должен быть строкой');
    } else {
      checkHttpUrl(source.url, errors, 'references/graph.json', `${id}.url`);
    }
  }

  for (const [id, topic] of Object.entries(graph.topics)) {
    if (!isPlainObject(topic)) {
      fail(errors, 'GRAPH', 'references/graph.json', id, 'тема должна быть объектом');
      continue;
    }
    if (typeof topic.note !== 'string' || !topic.note.trim()) {
      fail(errors, 'GRAPH', 'references/graph.json', `${id}.note`, 'note должен быть непустой строкой');
    } else {
      const note = topic.note;
      if (isAbsoluteLocal(note) || note.includes('?') || note.includes('#') || !note.endsWith('.md')) {
        fail(errors, 'GRAPH', 'references/graph.json', `${id}.note`, 'note должен быть относительным путём .md без query и fragment');
      } else {
        const joined = path.resolve(root, 'references', note);
        const notesRoot = path.join(root, 'references', 'notes');
        if (!isInside(notesRoot, joined)) {
          fail(errors, 'GRAPH', 'references/graph.json', `${id}.note`, 'note выходит за references/notes');
        } else {
          const real = safeRealpath(joined);
          const realNotes = safeRealpath(notesRoot);
          if (
            !containedRealDir(root, notesRoot) ||
            !real ||
            !realNotes ||
            !isInside(root, real) ||
            !isInside(realNotes, real) ||
            !isRegularFile(real)
          ) {
            fail(errors, 'GRAPH', 'references/graph.json', `${id}.note`, 'карточка отсутствует');
          } else {
            const doc = store.getDoc(real);
            if (!doc.proseText) {
              fail(errors, 'GRAPH', relFromRoot(root, real), id, 'карточка не содержит содержательного текста');
            }
            notesInGraph.set(toPosix(path.relative(realNotes, real)), id);
          }
        }
      }
    }

    if (!Array.isArray(topic.related)) {
      fail(errors, 'GRAPH', 'references/graph.json', `${id}.related`, 'related должен быть массивом');
    } else {
      for (const related of topic.related) {
        if (typeof related !== 'string' || !related) {
          fail(errors, 'GRAPH', 'references/graph.json', `${id}.related`, 'идентификатор соседа должен быть непустой строкой');
        } else if (!Object.hasOwn(graph.topics, related)) {
          fail(errors, 'GRAPH', 'references/graph.json', related, `неизвестный сосед темы ${id}`);
        }
      }
    }

    if (!Array.isArray(topic.sources) || topic.sources.length === 0) {
      fail(errors, 'GRAPH', 'references/graph.json', `${id}.sources`, 'нужен непустой массив источников');
    } else {
      for (const sourceId of topic.sources) {
        if (typeof sourceId !== 'string' || !sourceId) {
          fail(errors, 'GRAPH', 'references/graph.json', `${id}.sources`, 'идентификатор источника должен быть непустой строкой');
        } else if (!Object.hasOwn(graph.sources, sourceId)) {
          fail(errors, 'GRAPH', 'references/graph.json', sourceId, `неизвестный источник темы ${id}`);
        }
      }
    }
  }

  for (const name of notesOnDisk) {
    if (!notesInGraph.has(name)) {
      fail(errors, 'GRAPH', `references/notes/${name}`, name, 'карточка на диске отсутствует в графе');
    }
  }

  return { notes: notesInGraph };
}

function checkLinksAndNavigation(root, store, errors) {
  const readmePath = path.join(root, 'README.md');
  const readmeReal = isRegularFile(readmePath) ? safeRealpath(readmePath) : null;
  const readmeValid = Boolean(readmeReal && isInside(root, readmeReal));
  if (!readmeValid) {
    fail(errors, 'NAV', 'README.md', 'file', lstatSafe(readmePath) ? 'симлинк выходит за корень скилла или недопустимый файл' : 'файл отсутствует');
  }

  const files = markdownFiles(root);
  const readmeCards = new Set();
  const notesDir = path.join(root, 'references', 'notes');
  const patternsDir = path.join(root, 'references', 'patterns');
  const reachablePatterns = new Set();

  const realNotesDir = containedRealDir(root, notesDir) ? safeRealpath(notesDir) : null;
  const realPatternsDir = containedRealDir(root, patternsDir) ? safeRealpath(patternsDir) : null;
  if (lstatSafe(patternsDir) && !realPatternsDir) {
    fail(errors, 'NAV', 'references/patterns', 'patterns', 'каталог паттернов выходит за корень скилла');
  }

  for (const abs of files) {
    if (!isRegularFile(abs)) {
      fail(errors, 'LINK', relFromRoot(root, abs), 'file', 'ожидался обычный файл');
      continue;
    }
    const rel = relFromRoot(root, abs);
    const absReal = safeRealpath(abs);
    if (!absReal || !isInside(root, absReal)) {
      fail(errors, 'LINK', rel, 'file', 'симлинк выходит за корень скилла');
      continue;
    }
    const doc = store.getDoc(absReal);
    for (const link of doc.links) {
      const classified = classifyDest(link.dest);
      if (classified.type === 'empty') {
        fail(errors, 'LINK', rel, '()', 'пустое назначение ссылки');
        continue;
      }
      if (classified.type === 'scheme') {
        fail(errors, 'LINK', rel, link.dest, `недопустимая схема ${classified.scheme}`);
        continue;
      }
      if (classified.type === 'http') {
        checkHttpUrl(classified.dest, errors, rel, link.dest);
        continue;
      }
      if (classified.type === 'mailto' || classified.type === 'anchor') continue;
      const target = resolveLocalTarget({ root, fromFile: abs, dest: classified.dest, errors, category: 'LINK' });
      if (!target || link.kind !== 'link') continue;
      if (readmeValid && absReal === readmeReal && realNotesDir && isInside(realNotesDir, target)) {
        readmeCards.add(toPosix(path.relative(realNotesDir, target)));
      }
      if (realNotesDir && isInside(realNotesDir, absReal) && realPatternsDir && isInside(realPatternsDir, target)) {
        reachablePatterns.add(toPosix(path.relative(realPatternsDir, target)));
      }
    }
  }

  const notesOnDisk = realNotesDir ? listMarkdown(realNotesDir) : [];
  for (const name of notesOnDisk) {
    if (!readmeCards.has(name)) {
      fail(errors, 'NAV', `references/notes/${name}`, name, 'карточка не связана прямой ссылкой из README');
    }
  }

  const patternsOnDisk = realPatternsDir ? listMarkdown(realPatternsDir) : [];
  for (const name of patternsOnDisk) {
    const abs = path.join(realPatternsDir, name);
    const rel = `references/patterns/${name}`;
    const real = safeRealpath(abs);
    if (!real || !isInside(root, real)) {
      fail(errors, 'NAV', rel, name, 'симлинк выходит за корень скилла');
      continue;
    }
    if (!isRegularFile(real)) {
      fail(errors, 'NAV', rel, name, 'ожидался обычный файл');
      continue;
    }
    if (!reachablePatterns.has(name)) {
      fail(errors, 'NAV', rel, name, 'паттерн недостижим по навигационной ссылке из карточки');
    }
    const doc = store.getDoc(real);
    const https = doc.links.filter((link) => {
      if (link.kind !== 'link') return false;
      return classifyDest(link.dest).type === 'http' && validateHttpUrlReason(link.dest) === null;
    });
    if (https.length === 0) {
      fail(errors, 'NAV', rel, name, 'нет навигационной HTTP(S) ссылки на внешний материал');
    }
  }

  return { readmeCards };
}

function localNavigationTargets(root, fromFile, doc) {
  return doc.links
    .filter((link) => link.kind === 'link')
    .map((link) => {
      const classified = classifyDest(link.dest);
      if (classified.type !== 'local' && classified.type !== 'anchor') return null;
      return resolveLocalTarget({ root, fromFile, dest: classified.dest, errors: [], category: 'WEBHOOK' });
    })
    .filter(Boolean);
}

function checkWebhookRoute(root, graph, store, errors) {
  if (!graph || !isPlainObject(graph.topics) || !Object.hasOwn(graph.topics, WEBHOOK_TOPIC)) {
    fail(errors, 'WEBHOOK', 'references/graph.json', WEBHOOK_TOPIC, 'нет темы маршрута повторного вебхука');
    return;
  }
  const topic = graph.topics[WEBHOOK_TOPIC];
  if (!isPlainObject(topic) || typeof topic.note !== 'string') {
    fail(errors, 'WEBHOOK', 'references/graph.json', `${WEBHOOK_TOPIC}.note`, 'у темы нет карточки');
    return;
  }
  if (!Array.isArray(topic.sources) || !topic.sources.includes(WEBHOOK_SOURCE)) {
    fail(errors, 'WEBHOOK', 'references/graph.json', WEBHOOK_SOURCE, 'тема не содержит источник inbox');
  }
  const note = topic.note;
  if (isAbsoluteLocal(note) || note.includes('?') || note.includes('#') || !note.endsWith('.md')) {
    fail(errors, 'WEBHOOK', 'references/graph.json', `${WEBHOOK_TOPIC}.note`, 'карточка маршрута задана некорректно');
    return;
  }
  const notesRoot = path.join(root, 'references', 'notes');
  const noteAbs = path.resolve(root, 'references', note);
  const noteReal = safeRealpath(noteAbs);
  const realNotes = safeRealpath(notesRoot);
  if (
    !containedRealDir(root, notesRoot) ||
    !noteReal ||
    !realNotes ||
    !isInside(root, noteReal) ||
    !isInside(realNotes, noteReal) ||
    !isRegularFile(noteReal)
  ) {
    fail(errors, 'WEBHOOK', topic.note, WEBHOOK_TOPIC, 'карточка маршрута отсутствует');
    return;
  }

  const readmePath = path.join(root, 'README.md');
  const readmeReal = isRegularFile(readmePath) ? safeRealpath(readmePath) : null;
  const readmeTargets = readmeReal && isInside(root, readmeReal)
    ? localNavigationTargets(root, readmeReal, store.getDoc(readmeReal))
    : [];
  if (!readmeTargets.includes(noteReal)) {
    fail(errors, 'WEBHOOK', 'README.md', topic.note, 'README не ссылается на карточку маршрута');
  }

  const patternAbs = path.join(root, 'references', 'patterns', WEBHOOK_PATTERN);
  const patternReal = isRegularFile(patternAbs) ? safeRealpath(patternAbs) : null;
  const cardTargets = localNavigationTargets(root, noteReal, store.getDoc(noteReal));
  if (!patternReal || !isInside(root, patternReal) || !cardTargets.includes(patternReal)) {
    fail(errors, 'WEBHOOK', relFromRoot(root, noteReal), WEBHOOK_PATTERN, 'карточка не ссылается на паттерн inbox');
    return;
  }

  const patternDoc = store.getDoc(patternReal);
  const section = patternDoc.headings.find((heading) => CONSTRAINT_HEADING.test(heading.title));
  if (!section || !section.proseText) {
    fail(errors, 'WEBHOOK', `references/patterns/${WEBHOOK_PATTERN}`, 'constraint', 'нет содержательного раздела ограничений');
  }

  const source = isPlainObject(graph.sources) ? graph.sources[WEBHOOK_SOURCE] : null;
  const expected = source && typeof source.url === 'string' ? source.url : null;
  const navUrls = patternDoc.links
    .filter((link) => link.kind === 'link' && classifyDest(link.dest).type === 'http')
    .map((link) => link.dest);
  if (!expected || !navUrls.includes(expected)) {
    fail(errors, 'WEBHOOK', `references/patterns/${WEBHOOK_PATTERN}`, WEBHOOK_SOURCE, 'первоисточник паттерна не совпадает с URL источника графа');
  }
}

export function validateSkill(root) {
  const errors = [];
  const realRoot = fs.realpathSync(root);
  const store = createDocumentStore(realRoot);
  checkSkill(realRoot, store, errors);
  const graph = loadGraph(realRoot, errors);
  if (graph) checkGraph(realRoot, graph, store, errors);
  checkLinksAndNavigation(realRoot, store, errors);
  if (graph) checkWebhookRoute(realRoot, graph, store, errors);
  return { ok: errors.length === 0, errors };
}

export function main(argv = process.argv.slice(2), env = process.env, cwd = process.cwd()) {
  const resolved = resolveSkillRoot({ argv, env, cwd });
  if (!resolved.ok) {
    process.stderr.write(`${resolved.message}\n`);
    return resolved.code;
  }
  try {
    const result = validateSkill(resolved.root);
    if (result.ok) {
      process.stdout.write(`OK ${resolved.root}\n`);
      return 0;
    }
    for (const error of result.errors) {
      process.stderr.write(`${formatError(error)}\n`);
    }
    return 1;
  } catch (error) {
    process.stderr.write(`INTERNAL ${resolved.root}: ${error.message}\n`);
    return 1;
  }
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) {
  process.exitCode = main();
}
