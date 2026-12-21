import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const maxFiles = 128;
const maxFileBytes = 1024 * 1024;
const maxTotalBytes = 4 * maxFileBytes;
const sha256 = /^[a-f0-9]{64}$/;
const segment = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const digest = data => createHash('sha256').update(data).digest('hex');

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function relativePath(path) {
  if (typeof path !== 'string' || !path.split('/').every(part => segment.test(part))) {
    throw new Error('Unsafe external file path');
  }
  return path;
}

function planFiles(catalog, ids) {
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) {
    throw new Error('Choose a nonempty selection of distinct external skill IDs');
  }

  const jobs = [];
  let total = 0;
  for (const id of ids) {
    if (typeof id !== 'string' || !segment.test(id) || !Object.hasOwn(catalog, id)) {
      throw new Error('Unknown external skill ID');
    }
    const { repository, revision, files } = catalog[id];
    if (typeof repository !== 'string' || repository.split('/').length !== 2 ||
        !repository.split('/').every(part => segment.test(part)) || typeof revision !== 'string' ||
        !/^[a-f0-9]{40}$/.test(revision) || !Object.hasOwn(files, 'SKILL.md')) {
      throw new Error(`Invalid external source for ${id}`);
    }

    for (const [path, spec] of Object.entries(files)) {
      const output = `${id}/${relativePath(path)}`;
      const local = Object.hasOwn(spec, 'local');
      if (local === Object.hasOwn(spec, 'source') || !Number.isSafeInteger(spec.bytes) ||
          spec.bytes <= 0 || spec.bytes > maxFileBytes ||
          typeof spec.sha256 !== 'string' || !sha256.test(spec.sha256) ||
          (Object.hasOwn(spec, 'resultSha256') &&
           (typeof spec.resultSha256 !== 'string' || !sha256.test(spec.resultSha256)))) {
        throw new Error(`Invalid external file entry for ${output}`);
      }

      total += spec.bytes;
      if (jobs.length >= maxFiles || total > maxTotalBytes) {
        throw new Error('External source exceeds preparation limits');
      }
      const input = relativePath(local ? spec.local : spec.source);
      const url = local ? undefined :
        `https://raw.githubusercontent.com/${repository}/${revision}/skills/${id}/${input}`;
      jobs.push({ output, spec, input, url });
    }
  }

  const outputs = new Set(jobs.map(job => job.output));
  for (const { output } of jobs) {
    for (let parent = dirname(output); parent !== '.'; parent = dirname(parent)) {
      if (outputs.has(parent)) throw new Error(`Conflicting external output path: ${parent}`);
    }
  }
  return jobs;
}

async function checkDirectory(path) {
  let current = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!(await lstat(current)).isDirectory()) {
      throw new Error(`Expected a directory without symlinks: ${current}`);
    }
  }
}

async function checkDestination(destination) {
  await checkDirectory(dirname(destination));
  const existing = await lstat(destination).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw failure('EEXIST', 'Choose a new directory');
}

async function readLocal(path, bytes) {
  await checkDirectory(dirname(path));
  const checkFile = stat => {
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) {
      throw new Error(`Expected a regular file of ${bytes} bytes: ${path}`);
    }
  };
  checkFile(await lstat(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkFile(await file.stat());

    const data = Buffer.alloc(bytes + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function download(url, bytes) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`External download failed (HTTP ${response.status}): ${url}`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > bytes) throw new Error(`External download exceeds pinned length: ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function adapt(data, edits) {
  // Python offsets count Unicode code points and preserve a leading BOM.
  const text = Array.from(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data));
  const parts = [];
  let offset = 0;
  for (const [start, end, replacement] of edits) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < offset ||
        end < start || end > text.length || typeof replacement !== 'string') {
      throw new Error('Invalid Obsidian adaptation offsets');
    }
    parts.push(text.slice(offset, start).join(''), replacement);
    offset = end;
  }
  parts.push(text.slice(offset).join(''));
  return Buffer.from(parts.join(''));
}

/**
 * Prepare selected external skills in a fresh directory under a trusted temporary parent.
 * localRoot, when supplied, holds original remote bytes at <id>/<output-path>.
 * The caller owns the prepared directory and its cleanup after success.
 */
export async function prepareExternal({ ids, destination, localRoot, allowDownload = false }) {
  const catalog = JSON.parse(await readFile(join(packageRoot, 'sources.json'), 'utf8'));
  const jobs = planFiles(catalog, ids);
  const target = resolve(destination);
  const inputRoot = localRoot === undefined ? undefined : resolve(localRoot);
  await checkDestination(target);
  if (!inputRoot && allowDownload !== true && jobs.some(job => job.url)) {
    throw failure('EXTERNAL_DOWNLOAD_REQUIRED', 'External skill preparation requires local files or download consent');
  }

  const files = [];
  let outputBytes = 0;
  for (const { output, spec, input, url } of jobs) {
    let data;
    if (!url) data = await readLocal(join(packageRoot, input), spec.bytes);
    else if (inputRoot) data = await readLocal(join(inputRoot, output), spec.bytes);
    else data = await download(url, spec.bytes);

    if (data.length !== spec.bytes || digest(data) !== spec.sha256) {
      throw new Error(`External source length or SHA-256 mismatch: ${output}`);
    }
    if (spec.resultSha256) {
      const edits = JSON.parse(await readFile(join(packageRoot, 'obsidian-edits.json'), 'utf8'));
      data = adapt(data, edits);
      if (digest(data) !== spec.resultSha256) throw new Error(`Obsidian adaptation mismatch: ${output}`);
    }

    outputBytes += data.length;
    if (data.length > maxFileBytes || outputBytes > maxTotalBytes) {
      throw new Error('External output exceeds preparation limits');
    }
    files.push({ path: output, data, bytes: data.length, sha256: spec.resultSha256 ?? spec.sha256 });
  }

  await checkDestination(target);
  await mkdir(target, { mode: 0o700 });
  try {
    for (const { path, data } of files) {
      const output = join(target, path);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await writeFile(output, data, { flag: 'wx', mode: 0o600 });
      await chmod(output, 0o600);
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  return { directory: target, files: files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , option, destination, extra] = process.argv;
  try {
    if (option !== '--download' || !destination || extra !== undefined) {
      throw failure('EXTERNAL_DOWNLOAD_REQUIRED', 'Usage: node external/prepare.mjs --download <directory>');
    }
    const catalog = JSON.parse(await readFile(join(packageRoot, 'sources.json'), 'utf8'));
    const ids = Object.keys(catalog);
    const { files } = await prepareExternal({ ids, destination, allowDownload: true });
    console.log(`${ids.length} skills, ${files.length} verified files`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = ['EEXIST', 'EXTERNAL_DOWNLOAD_REQUIRED'].includes(error.code) ? 2 : 1;
  }
}
