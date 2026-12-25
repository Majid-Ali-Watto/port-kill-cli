import process from 'node:process';
import { execAsync, shareLatest } from './exec.js';
import { planKill, recentProcessTable } from './tree.js';

const GRACE_MS = 3000; // time to shut down cleanly after SIGTERM (a database flushing, a server draining)
const SETTLE_MS = 300; // most processes are gone by now; after this, look closer at those that are not
const KILLED_MS = 1000; // SIGKILL cannot be refused, but the kernel may need a moment

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Pids this run has already signalled. Selecting several ports can name a process that is also under
// another selected one (a helper beneath the app that was just stopped); it is done, not a failure.
const signalled = new Set();

const alive = (pid) => {
  try {
    process.kill(pid, 0); // Throws ESRCH if process already exited
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, but is not ours
  }
};

// A killed process its parent has not collected yet (a zombie) still answers kill(pid, 0) but holds nothing.
const runningSince = shareLatest(async () => {
  if (process.platform === 'win32') return { has: alive };
  try {
    const rows = (await execAsync('ps', ['-A', '-o', 'pid=,stat='], { timeout: 5000 })).split('\n').map((row) => row.trim().split(/\s+/));
    return new Set(rows.filter(([, stat]) => stat && !stat.startsWith('Z')).map(([pid]) => Number(pid)));
  } catch {
    return { has: alive };
  }
});

/** Wait until the pids are gone, `ms` passed, or `enough()` says there is no need to. Resolves to those left. */
async function waitForExit(pids, ms, enough = async () => false) {
  const start = Date.now();
  let left = pids.filter(alive);
  while (left.length > 0 && Date.now() - start < ms) {
    await sleep(50);
    left = left.filter(alive);
    if (left.length === 0 || Date.now() - start < SETTLE_MS) continue;
    const running = await runningSince(Date.now());
    left = left.filter((pid) => running.has(pid));
    if (left.length > 0 && (await enough(left))) break;
    if (left.length > 0) await sleep(150);
  }
  return left;
}

/**
 * Kill a process, but only while it still holds the port it was found on. Pids are reused, and the
 * target list can be stale (the interactive picker waits on the user), so `stillHolds` is checked
 * right before signalling and again before escalating to SIGKILL.
 * On Linux/macOS only the holder is signalled unless `scope` widens it to what runs under it
 * ('children', which `taskkill /T` always does on Windows) or to its parent too ('parent'); see planKill
 * for what is always spared. Those other pids come from one `ps` snapshot taken just before signalling,
 * which is why they are not re-checked like the holder.
 * @param {number} pid
 * @param {boolean} force
 * @param {() => boolean | Promise<boolean>} stillHolds
 * @param {'holder' | 'children' | 'parent'} [scope]
 * @returns {Promise<string>} how the process was ended, for reporting
 */
export async function killPid(pid, force, stillHolds, scope = 'holder') {
  // process.kill(0) and negative pids signal whole process groups; pid 1 is init. Never valid here.
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`refusing to signal invalid PID ${pid}`);

  // Slow lookups first: from the last await to the signals nothing else runs, so targets cannot interleave.
  const table = scope === 'holder' || process.platform === 'win32' ? new Map() : await recentProcessTable();
  const holding = await stillHolds();
  if (signalled.has(pid)) {
    await waitForExit([pid], GRACE_MS + KILLED_MS);
    return 'SIGTERM (stopped with another selected process)';
  }
  if (!holding) throw new Error('process is no longer listening on that port (already exited?)');

  if (process.platform === 'win32') {
    try {
      await execAsync('taskkill', ['/PID', String(pid), '/T', '/F']);
    } catch (err) {
      if (alive(pid)) throw err; // otherwise it went down with another selected process
    }
    await waitForExit([pid], KILLED_MS);
    return 'taskkill /T /F';
  }

  const { pids, parent, note } = planKill(table, pid, scope, process.pid);

  // The holder's failures are the caller's (permission denied, already gone); the rest are best effort.
  const signal = (target, sig) => {
    try {
      process.kill(target, sig);
      signalled.add(target);
      return true;
    } catch (err) {
      if (target === pid) throw err;
      return false;
    }
  };

  const sent = pids.filter((p) => signal(p, force ? 'SIGKILL' : 'SIGTERM')); // the holder is first
  const parentSent = parent && sent.includes(parent.pid);
  const others = sent.length - 1 - (parentSent ? 1 : 0);
  const also = [
    parentSent && `parent ${parent.name} (PID ${parent.pid})`,
    others > 0 && `${others} other process${others === 1 ? '' : 'es'}`,
  ].filter(Boolean);
  const notes = [note, parent && !parentSent && `parent ${parent.name} (PID ${parent.pid}) could not be stopped`].filter(Boolean);
  const detail = (also.length ? ` + ${also.join(' and ')}` : '') + (notes.length ? ` (${notes.join(', ')})` : '');

  const confirmKilled = async (killed) => {
    const left = await waitForExit(killed, KILLED_MS);
    if (left.includes(pid) && (await stillHolds())) throw new Error('process did not exit after SIGKILL');
  };

  if (force) {
    await confirmKilled(sent);
    return `SIGKILL (forced)${detail}`;
  }

  // A holder that let go of the port but is still finishing its work needs no more waiting, and no SIGKILL.
  const left = await waitForExit(sent, GRACE_MS, async (pending) => pending.every((p) => p === pid) && !(await stillHolds()));
  const holderStuck = left.includes(pid) && (await stillHolds());
  const killed = left.filter((p) => (p !== pid || holderStuck) && alive(p) && signal(p, 'SIGKILL'));
  await confirmKilled(killed);
  return `${killed.length > 0 ? 'SIGTERM, then SIGKILL' : 'SIGTERM (graceful)'}${detail}`;
}
