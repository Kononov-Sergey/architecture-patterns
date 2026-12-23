import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./prepare.py', import.meta.url));
const pythonArgs = ['-I', '-B', script];
const dependencyCode = 'EXTERNAL_PYTHON_REQUIRED';

function dependencyError() {
  return Object.assign(new Error('Python 3.10+ is required for external skill preparation'), {
    code: dependencyCode,
  });
}

/**
 * Prepare selected external skills in a fresh directory under a trusted temporary parent.
 * localRoot, when supplied, holds original remote bytes at <id>/<output-path>.
 * The caller owns the prepared directory and its cleanup after success.
 */
export async function prepareExternal({ ids, destination, localRoot, allowDownload = false }) {
  if (localRoot !== undefined && typeof localRoot !== 'string') {
    throw new TypeError('Invalid external directory path');
  }
  const input = JSON.stringify({ ids, destination, localRoot });
  const args = [...pythonArgs, '--request-json'];
  if (allowDownload === true) args.push('--download');

  return new Promise((resolve, reject) => {
    const child = execFile('python3', args, (error, stdout) => {
      if (error?.code === 'ENOENT') return reject(dependencyError());
      let response;
      try {
        response = JSON.parse(stdout);
      } catch {
        return reject(new Error('External preparation did not return a valid response'));
      }
      if (response?.error && typeof response.error.message === 'string') {
        return reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
      }
      if (error || typeof response?.result?.directory !== 'string' || !Array.isArray(response.result.files)) {
        return reject(new Error('External preparation did not return a valid response'));
      }
      resolve(response.result);
    });
    child.stdin.on('error', () => {}); // The child exit supplies the error if it closes IPC early.
    child.stdin.end(input);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , option, destination, extra] = process.argv;
  if (option !== '--download' || !destination || extra !== undefined) {
    console.error('Usage: node external/prepare.mjs --download <directory>');
    process.exitCode = 2;
  } else {
    execFile('python3', [...pythonArgs, '--download', '--', destination], (error, stdout, stderr) => {
      process.stdout.write(stdout);
      process.stderr.write(stderr);
      if (error?.code === 'ENOENT') {
        console.error(dependencyError().message);
        process.exitCode = 2;
      } else if (error) {
        process.exitCode = typeof error.code === 'number' ? error.code : 1;
      }
    });
  }
}
