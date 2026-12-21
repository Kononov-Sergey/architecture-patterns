#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL_NAME = 'architecture-patterns';
const WEBHOOK_TOPIC = 'duplicate-integrations';
const WEBHOOK_PATTERN = 'webhook-inbox.md';
const WEBHOOK_SOURCE = 'webhook-inbox';
const CONSTRAINT_HEADING = /огранич|limit|constraint|caveat/i;
const REQUIRED_SKILL_POINTERS = ['README.md', 'references/graph.json', 'references/primary-sources.md'];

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
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return { ok: false, code: 2, message: `LAUNCH ${source}: ${resolved} — корень недоступен` };
  }
  const realStat = statSafe(real);
  if (!realStat || !realStat.isDirectory()) {
    return { ok: false, code: 2, message: `LAUNCH ${source}: ${resolved} — корень должен быть каталогом` };
  }
  return { ok: true, root: real, source };
}

function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function stripFenced(text) {
  return text.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gm, '');
}

function stripInlineCode(text) {
  return text.replace(/`[^`\n]*`/g, '');
}

export function visibleMarkdown(text) {
  return stripInlineCode(stripFenced(stripComments(text)));
}

function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) {
    return { ok: false, reason: 'нет YAML frontmatter' };
  }
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { ok: false, reason: 'frontmatter не закрыт' };
  }
  const raw = match[1];
  const body = match[2];
  const fields = {};
  const lines = raw.split(/\r?\n/);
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
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else if ((key === 'name' || key === 'description') && /^[[{]/.test(rawValue.trim())) {
      return { ok: false, reason: `${key} должен быть простой строкой` };
    }
    fields[key] = value;
  }
  return { ok: true, fields, body };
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

function collectMentionedReferenceFiles(body) {
  const visible = stripFenced(stripComments(body));
  const found = new Set();
  const re = /references\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+/g;
  let match;
  while ((match = re.exec(visible))) {
    found.add(match[0]);
  }
  return found;
}

function parseDestination(raw) {
  let dest = raw.trim();
  if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim();
  const titled = dest.match(/^(\S+)(?:\s+("[^"]*"|'[^']*'|\([^)]*\)))?$/);
  if (titled) dest = titled[1];
  return dest;
}

function readBalanced(text, start, open, close) {
  if (text[start] !== open) return null;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] === open) depth += 1;
    else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) return { value: text.slice(start + 1, i), end: i + 1 };
    }
  }
  return null;
}

function isEscaped(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function isBlankLine(line) {
  return /^\s*$/.test(line);
}

function consumeDestination(text) {
  let i = 0;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  if (i >= text.length) return null;
  if (text[i] === '<') {
    const end = text.indexOf('>', i + 1);
    if (end < 0) return null;
    return { dest: text.slice(i + 1, end), rest: text.slice(end + 1) };
  }
  let j = i;
  while (j < text.length && text[j] !== ' ' && text[j] !== '\t') j += 1;
  if (j === i) return null;
  return { dest: text.slice(i, j), rest: text.slice(j) };
}

function titleCloser(open) {
  if (open === '"') return '"';
  if (open === "'") return "'";
  if (open === '(') return ')';
  return null;
}

function consumeTitle(lines, startLine, startCol) {
  const first = lines[startLine];
  let col = startCol;
  while (first[col] === ' ' || first[col] === '\t') col += 1;
  const closer = titleCloser(first[col]);
  if (!closer) return null;
  let lineIndex = startLine;
  col += 1;
  while (lineIndex < lines.length) {
    const line = lines[lineIndex];
    if (lineIndex > startLine && isBlankLine(line)) return null;
    while (col < line.length) {
      if (line[col] === '\\') {
        col += 2;
        continue;
      }
      if (line[col] === closer) {
        if (!/^[ \t]*$/.test(line.slice(col + 1))) return null;
        return { end: lineIndex };
      }
      col += 1;
    }
    lineIndex += 1;
    col = 0;
  }
  return null;
}

function finishDefinition(lines, destLine, destPart, label) {
  const afterDest = destPart.rest;
  if (/^[ \t]*$/.test(afterDest)) {
    if (destLine + 1 < lines.length && !isBlankLine(lines[destLine + 1])) {
      const nextTitle = consumeTitle(lines, destLine + 1, 0);
      if (nextTitle) return { end: nextTitle.end, label, dest: destPart.dest };
    }
    return { end: destLine, label, dest: destPart.dest };
  }
  if (!/^[ \t]+/.test(afterDest)) return null;
  const sameLineTitle = consumeTitle(lines, destLine, lines[destLine].length - afterDest.length);
  if (!sameLineTitle) return null;
  return { end: sameLineTitle.end, label, dest: destPart.dest };
}

function parseLinkDefinition(lines, start) {
  const head = lines[start].match(/^ {0,3}\[([^\]]+)\]:(.*)$/);
  if (!head) return null;
  const sameLineDest = consumeDestination(head[2]);
  if (sameLineDest) return finishDefinition(lines, start, sameLineDest, head[1]);
  if (!/^[ \t]*$/.test(head[2])) return null;
  if (start + 1 >= lines.length || isBlankLine(lines[start + 1])) return null;
  const nextDest = consumeDestination(lines[start + 1]);
  if (!nextDest) return null;
  return finishDefinition(lines, start + 1, nextDest, head[1]);
}

function isAtxHeading(line) {
  return /^ {0,3}#{1,6}(?:\s|$)/.test(line);
}

function collectDefinitions(text) {
  const refs = new Map();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept = [];
  let paragraphOpen = false;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (isBlankLine(line) || isAtxHeading(line)) {
      kept.push(line);
      paragraphOpen = false;
      i += 1;
      continue;
    }
    if (!paragraphOpen) {
      const parsed = parseLinkDefinition(lines, i);
      if (parsed) {
        refs.set(parsed.label.trim().toLowerCase(), parseDestination(parsed.dest));
        i = parsed.end + 1;
        paragraphOpen = false;
        continue;
      }
    }
    kept.push(line);
    paragraphOpen = true;
    i += 1;
  }
  return { refs, scanText: kept.join('\n') };
}

export function extractLinks(markdown) {
  const text = visibleMarkdown(markdown);
  const { refs, scanText } = collectDefinitions(text);

  const links = [];
  for (let i = 0; i < scanText.length; i += 1) {
    if (scanText[i] === '[' && isEscaped(scanText, i)) continue;
    const image = scanText[i] === '!' && scanText[i + 1] === '[' && !isEscaped(scanText, i);
    const start = image ? i + 1 : scanText[i] === '[' ? i : -1;
    if (start < 0) continue;
    const label = readBalanced(scanText, start, '[', ']');
    if (!label) continue;
    let dest = null;
    let kind = image ? 'image' : 'link';
    if (scanText[label.end] === '(') {
      const inner = readBalanced(scanText, label.end, '(', ')');
      if (!inner) {
        links.push({ kind, dest: '', empty: true });
        i = label.end;
        continue;
      }
      dest = parseDestination(inner.value);
      i = inner.end - 1;
    } else if (scanText[label.end] === '[') {
      const ref = readBalanced(scanText, label.end, '[', ']');
      if (!ref) continue;
      const key = (ref.value.trim() || label.value.trim()).toLowerCase();
      dest = refs.has(key) ? refs.get(key) : null;
      i = ref.end - 1;
      if (dest === null) {
        links.push({ kind, dest: '', empty: true, missingRef: key });
        continue;
      }
    } else {
      const key = label.value.trim().toLowerCase();
      if (!image && refs.has(key)) {
        dest = refs.get(key);
        i = label.end - 1;
      } else {
        i = label.end - 1;
        continue;
      }
    }
    links.push({ kind, dest, empty: dest === '' });
  }
  return links;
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
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) {
    const scheme = dest.slice(0, dest.indexOf(':')).toLowerCase();
    if (scheme === 'http' || scheme === 'https') return { type: 'http', dest };
    if (scheme === 'mailto') return { type: 'mailto', dest };
    return { type: 'scheme', dest, scheme };
  }
  if (dest.startsWith('#')) return { type: 'anchor', dest };
  return { type: 'local', dest };
}

function checkHttpUrl(url, errors, file, detail) {
  if (hasWhitespace(url)) {
    fail(errors, 'URL', file, detail, 'URL содержит пробельные символы');
    return false;
  }
  if (!/^https?:\/\//i.test(url)) {
    fail(errors, 'URL', file, detail, 'ожидался абсолютный HTTP(S) URL');
    return false;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      fail(errors, 'URL', file, detail, 'ожидался абсолютный HTTP(S) URL');
      return false;
    }
    if (!parsed.host) {
      fail(errors, 'URL', file, detail, 'у URL нет хоста');
      return false;
    }
    return true;
  } catch {
    fail(errors, 'URL', file, detail, 'URL синтаксически некорректен');
    return false;
  }
}

function resolveLocalTarget({ root, fromFile, dest, errors, category }) {
  const file = relFromRoot(root, fromFile);
  if (dest === '') {
    fail(errors, category, file, dest || '(empty)', 'пустое назначение ссылки');
    return null;
  }
  const { pathPart } = splitDest(dest);
  if (pathPart === '') return fromFile;
  if (isAbsoluteLocal(pathPart)) {
    fail(errors, category, file, dest, 'абсолютный локальный путь запрещён');
    return null;
  }
  const joined = path.resolve(path.dirname(fromFile), pathPart);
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

function isRegularFile(abs) {
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) return fs.statSync(abs).isFile();
    return lst.isFile();
  } catch {
    return false;
  }
}

function listMarkdown(dir) {
  if (!statSafe(dir)?.isDirectory()) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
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

function meaningfulText(markdown) {
  const visible = visibleMarkdown(markdown)
    .split(/\r?\n/)
    .filter((line) => !/^\s{0,3}#{1,6}\s+/.test(line))
    .join('\n')
    .replace(/^\s*[-*+]\s+/gm, '')
    .trim();
  return visible;
}

function headingLevel(line) {
  const match = line.match(/^\s{0,3}(#{1,6})\s+/);
  return match ? match[1].length : 0;
}

function findConstraintSection(markdown) {
  const lines = stripComments(markdown).split(/\r?\n/);
  let inFence = false;
  let fence = '';
  for (let i = 0; i < lines.length; i += 1) {
    const fenceMatch = lines[i].match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fence = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fence) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    if (/<!--/.test(lines[i])) continue;
    const level = headingLevel(lines[i]);
    if (!level) continue;
    const title = lines[i].replace(/^\s{0,3}#{1,6}\s+/, '');
    if (!CONSTRAINT_HEADING.test(title)) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextFence = lines[j].match(/^\s{0,3}(`{3,}|~{3,})/);
      if (nextFence) {
        body.push(lines[j]);
        continue;
      }
      const nextLevel = headingLevel(lines[j]);
      if (nextLevel && nextLevel <= level) break;
      body.push(lines[j]);
    }
    return { heading: title, body: body.join('\n') };
  }
  return null;
}

function checkSkill(root, errors) {
  const skillPath = path.join(root, 'SKILL.md');
  if (!isRegularFile(skillPath)) {
    fail(errors, 'SKILL', 'SKILL.md', 'file', 'файл отсутствует');
    return null;
  }
  const parsed = parseFrontmatter(readText(skillPath));
  if (!parsed.ok) {
    fail(errors, 'SKILL', 'SKILL.md', 'frontmatter', parsed.reason);
    return null;
  }
  if (parsed.fields.name !== SKILL_NAME) {
    fail(errors, 'SKILL', 'SKILL.md', 'name', `ожидалось имя ${SKILL_NAME}`);
  }
  if (!parsed.fields.description || !String(parsed.fields.description).trim()) {
    fail(errors, 'SKILL', 'SKILL.md', 'description', 'описание пусто');
  }
  if (!parsed.body.trim()) {
    fail(errors, 'SKILL', 'SKILL.md', 'body', 'тело документа пусто');
  }
  const bodyVisible = stripFenced(stripComments(parsed.body));
  for (const pointer of REQUIRED_SKILL_POINTERS) {
    if (!hasToken(bodyVisible, pointer)) {
      fail(errors, 'SKILL', 'SKILL.md', pointer, 'нет структурного указателя в теле');
    }
    const abs = path.join(root, pointer);
    const real = safeRealpath(abs);
    if (!real || !isInside(root, real) || !statSafe(real)?.isFile()) {
      fail(errors, 'SKILL', 'SKILL.md', pointer, 'упомянутый файл отсутствует внутри корня');
    }
  }
  for (const mentioned of collectMentionedReferenceFiles(parsed.body)) {
    const abs = path.join(root, mentioned);
    const real = safeRealpath(abs);
    if (!real || !isInside(root, real) || !statSafe(real)?.isFile()) {
      fail(errors, 'SKILL', 'SKILL.md', mentioned, 'упомянутый файл отсутствует внутри корня');
    }
  }
  return parsed;
}

function loadGraph(root, errors) {
  const graphPath = path.join(root, 'references', 'graph.json');
  if (!statSafe(graphPath)?.isFile()) {
    fail(errors, 'GRAPH', 'references/graph.json', 'file', 'файл отсутствует');
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readText(graphPath));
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

function checkGraph(root, graph, errors) {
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
          if (!containedRealDir(root, notesRoot) || !real || !realNotes || !isInside(root, real) || !isInside(realNotes, real) || !statSafe(real)?.isFile()) {
            fail(errors, 'GRAPH', 'references/graph.json', `${id}.note`, 'карточка отсутствует');
          } else {
            const text = readText(real);
            if (!meaningfulText(text)) {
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
    if (![...notesInGraph.keys()].includes(name)) {
      fail(errors, 'GRAPH', `references/notes/${name}`, name, 'карточка на диске отсутствует в графе');
    }
  }

  return { notes: notesInGraph };
}

function markdownFiles(root) {
  const files = [];
  for (const name of ['SKILL.md', 'README.md']) {
    const abs = path.join(root, name);
    if (statSafe(abs)?.isFile()) files.push(abs);
  }
  const walk = (dir) => {
    if (!statSafe(dir)?.isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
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

function checkLinksAndNavigation(root, graph, errors) {
  const readmePath = path.join(root, 'README.md');
  if (!statSafe(readmePath)?.isFile()) {
    fail(errors, 'NAV', 'README.md', 'file', 'файл отсутствует');
  }

  const files = markdownFiles(root);
  const cardLinks = new Map();
  const readmeCards = new Set();
  const notesDir = path.join(root, 'references', 'notes');
  const patternsDir = path.join(root, 'references', 'patterns');
  const reachablePatterns = new Set();

  for (const abs of files) {
    if (!isRegularFile(abs)) {
      fail(errors, 'LINK', relFromRoot(root, abs), 'file', 'ожидался обычный файл');
      continue;
    }
    const text = readText(abs);
    const rel = relFromRoot(root, abs);
    const links = extractLinks(text);
    for (const link of links) {
      if (link.empty) {
        fail(errors, 'LINK', rel, link.missingRef || '()', 'пустое или неразрешённое назначение ссылки');
        continue;
      }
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
      if (path.resolve(abs) === path.resolve(readmePath) && isInside(notesDir, target)) {
        readmeCards.add(toPosix(path.relative(notesDir, target)));
      }
      if (isInside(notesDir, abs) && isInside(patternsDir, target)) {
        reachablePatterns.add(toPosix(path.relative(patternsDir, target)));
      }
    }
  }

  const notesOnDisk = listMarkdown(notesDir);
  for (const name of notesOnDisk) {
    if (!readmeCards.has(name)) {
      fail(errors, 'NAV', `references/notes/${name}`, name, 'карточка не связана прямой ссылкой из README');
    }
  }

  const patternsOnDisk = listMarkdown(patternsDir);
  for (const name of patternsOnDisk) {
    const abs = path.join(patternsDir, name);
    if (!isRegularFile(abs)) {
      fail(errors, 'NAV', `references/patterns/${name}`, name, 'ожидался обычный файл');
      continue;
    }
    const text = readText(abs);
    const rel = `references/patterns/${name}`;
    if (!reachablePatterns.has(name)) {
      fail(errors, 'NAV', rel, name, 'паттерн недостижим по навигационной ссылке из карточки');
    }
    const https = extractLinks(text).filter((link) => {
      if (link.kind !== 'link' || link.empty) return false;
      return classifyDest(link.dest).type === 'http' && !hasWhitespace(link.dest);
    });
    if (https.length === 0) {
      fail(errors, 'NAV', rel, name, 'нет навигационной HTTP(S) ссылки на внешний материал');
    }
  }

  return { cardLinks, readmeCards };
}

function checkWebhookRoute(root, graph, errors) {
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
  if (!containedRealDir(root, notesRoot) || !noteReal || !realNotes || !isInside(root, noteReal) || !isInside(realNotes, noteReal) || !isRegularFile(noteReal)) {
    fail(errors, 'WEBHOOK', topic.note, WEBHOOK_TOPIC, 'карточка маршрута отсутствует');
    return;
  }
  const readmePath = path.join(root, 'README.md');
  const readmeTargets = isRegularFile(readmePath)
    ? extractLinks(readText(readmePath))
      .filter((link) => link.kind === 'link' && !link.empty)
      .map((link) => resolveLocalTarget({
        root,
        fromFile: readmePath,
        dest: classifyDest(link.dest).type === 'local' || classifyDest(link.dest).type === 'anchor' ? link.dest : '',
        errors: [],
        category: 'WEBHOOK',
      }))
      .filter(Boolean)
    : [];
  if (!readmeTargets.includes(noteReal)) {
    fail(errors, 'WEBHOOK', 'README.md', topic.note, 'README не ссылается на карточку маршрута');
  }

  const patternAbs = path.join(root, 'references', 'patterns', WEBHOOK_PATTERN);
  const patternReal = isRegularFile(patternAbs) ? safeRealpath(patternAbs) : null;
  const cardLinks = extractLinks(readText(noteReal)).filter((link) => link.kind === 'link' && !link.empty);
  const cardTargets = cardLinks
    .map((link) => {
      const classified = classifyDest(link.dest);
      if (classified.type !== 'local' && classified.type !== 'anchor') return null;
      return resolveLocalTarget({ root, fromFile: noteReal, dest: classified.dest, errors: [], category: 'WEBHOOK' });
    })
    .filter(Boolean);
  if (!patternReal || !cardTargets.includes(patternReal)) {
    fail(errors, 'WEBHOOK', relFromRoot(root, noteReal), WEBHOOK_PATTERN, 'карточка не ссылается на паттерн inbox');
    return;
  }

  const patternText = readText(patternReal);
  const section = findConstraintSection(patternText);
  if (!section || !meaningfulText(section.body)) {
    fail(errors, 'WEBHOOK', `references/patterns/${WEBHOOK_PATTERN}`, 'constraint', 'нет содержательного раздела ограничений');
  }

  const source = isPlainObject(graph.sources) ? graph.sources[WEBHOOK_SOURCE] : null;
  const expected = source && typeof source.url === 'string' ? source.url : null;
  const navUrls = extractLinks(patternText)
    .filter((link) => link.kind === 'link' && !link.empty && classifyDest(link.dest).type === 'http')
    .map((link) => link.dest);
  if (!expected || !navUrls.includes(expected)) {
    fail(errors, 'WEBHOOK', `references/patterns/${WEBHOOK_PATTERN}`, WEBHOOK_SOURCE, 'первоисточник паттерна не совпадает с URL источника графа');
  }
}

export function validateSkill(root) {
  const errors = [];
  const realRoot = fs.realpathSync(root);
  checkSkill(realRoot, errors);
  const graph = loadGraph(realRoot, errors);
  if (graph) checkGraph(realRoot, graph, errors);
  checkLinksAndNavigation(realRoot, graph, errors);
  if (graph) checkWebhookRoute(realRoot, graph, errors);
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
