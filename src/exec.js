import { execFile } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

// Windows searches the working directory before PATH when resolving a command, so running pk
// inside an untrusted folder holding a netstat.exe/docker.exe would execute it. Running from
// System32 makes that lookup hit the real system tools first.
const cwd = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') : undefined;

// The 1 MiB default overflows on hosts with many sockets (netstat -ano lists every connection).
const maxBuffer = 64 * 1024 * 1024;

const execFileAsync = promisify(execFile);

/** Run a tool without a shell and without blocking, so slow ones overlap. Resolves to stdout. */
export const execAsync = async (cmd, args, options) => (await execFileAsync(cmd, args, { maxBuffer, ...options, cwd })).stdout;

/**
 * Let concurrent callers share one run of a slow tool. The returned function takes the oldest start
 * time (ms) the caller accepts; callers that need newer data than the run in progress share one follow-up.
 */
export function shareLatest(fn) {
  let current;
  let next;
  const start = () => {
    const run = { at: Date.now(), busy: true, promise: fn() };
    const done = () => { run.busy = false; };
    run.promise.then(done, done);
    current = run;
    return run.promise;
  };
  return (since) => {
    if (current?.at >= since) return current.promise;
    if (!current?.busy) return start();
    next ??= current.promise.catch(() => {}).then(() => {
      next = undefined;
      return start();
    });
    return next;
  };
}
