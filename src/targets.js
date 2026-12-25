import { c } from './colors.js';
import { isDockerProxy, listContainerPorts, stopContainer } from './docker.js';
import { shareLatest } from './exec.js';
import { killPid } from './kill.js';
import { portLabel } from './args.js';
import { addProcessDetails, listSockets, listUnownedMac, reach } from './listeners.js';

/**
 * A target is something occupying a port that pk can free: a host process or a Docker container.
 * `protocol` is 'tcp' or 'udp'; `address` is the bind address; `user` and `command` come from `ps`
 * and may be absent (Windows, no ps).
 * @typedef {{ kind: 'process', port: number, protocol: string, pid: number, name: string, address: string, user?: string, command?: string }
 *         | { kind: 'container', port: number, protocol: string, id: string, name: string, image: string, address: string }} Target
 */

const slot = (t) => `${t.port}/${t.protocol}`;

/**
 * Find everything occupying the given ports, or every port in use over `protocols` when none are given.
 * Ports published by a container map to the container, not to Docker's proxy process.
 * @param {{ port: number, protocol: string }[]} [ports]
 * @param {string[]} [protocols] what to list when no ports are given
 * @returns {Promise<{ targets: Target[], unowned: { port: number, protocol: string }[] }>}
 *   `unowned` are ports in use by a process we may not see (another user's), so not free either
 */
export async function findTargets(ports = [], protocols = ['tcp']) {
  const wanted = ports.length ? new Set(ports.map(slot)) : null;
  const scope = wanted ? [...new Set(ports.map((p) => p.protocol))] : protocols;

  const [containerPorts, listed, macPorts] = await Promise.all([listContainerPorts(), listSockets(scope), listUnownedMac()]);
  const listeners = listed.filter((l) => l.pid);
  const containers = containerPorts.filter((t) => scope.includes(t.protocol));
  const dockerPorts = new Set(containers.map(slot));
  const processes = listeners.filter((l) => !(dockerPorts.has(slot(l)) && isDockerProxy(l.name)));

  const found = [
    ...containers.map((t) => ({ kind: 'container', ...t })),
    ...processes.map((t) => ({ kind: 'process', ...t })),
  ]
    .filter((t) => !wanted || wanted.has(slot(t)))
    .sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));

  const known = new Set(found.map(slot));
  const unowned = new Map();
  for (const l of [...listed, ...macPorts]) {
    if (!l.pid && scope.includes(l.protocol) && !known.has(slot(l)) && (!wanted || wanted.has(slot(l)))) unowned.set(slot(l), l);
  }
  return { targets: await addProcessDetails(found), unowned: [...unowned.values()].sort((a, b) => a.port - b.port) };
}

/** Identity of the thing to stop; one container or process can hold several ports. */
export const targetKey = (t) => (t.kind === 'container' ? `container:${t.id}` : `process:${t.pid}`);

/**
 * Make untrusted text (a process can name itself anything) safe to print: control characters,
 * including ESC and newlines, could otherwise rewrite the terminal or forge output lines, and
 * bidi overrides / zero-width / line-separator characters can visually reorder or hide text.
 */
export const printable = (text) =>
  String(text).replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ');

export const describe = (t) =>
  t.kind === 'container'
    ? `Docker container ${c.bold(printable(t.name))} ${c.dim(`(${t.id})`)}`
    : `${c.bold(printable(t.name))} ${c.dim(`(PID ${t.pid})`)}`;

/** Plain, sanitized text for each table column of a target (see ui.js). UDP ports read ":5353/udp". */
export const cellsOf = (t) => ({
  port: `:${portLabel(t.port, t.protocol)}`,
  name: printable(t.name),
  id: t.kind === 'container' ? t.id.slice(0, 12) : String(t.pid),
  user: t.kind === 'container' ? 'container' : printable(t.user ?? ''),
  access: printable(reach(t.address)),
  command: printable(t.kind === 'container' ? t.image : (t.command ?? '')),
});

const MAX_COMMAND = 100;

/** Owner and command (or container image), uncolored; '' when nothing is known. */
export function extra(t) {
  const parts = [];
  if (t.user) parts.push(`user ${printable(t.user)}`);
  if (t.command) {
    const cmd = printable(t.command);
    parts.push(`cmd ${cmd.length > MAX_COMMAND ? `${cmd.slice(0, MAX_COMMAND - 1)}…` : cmd}`);
  }
  if (t.image) parts.push(`image ${printable(t.image)}`);
  return parts.join(' · ');
}

// Targets freed at once check their ports at the same moments, so they share scans instead of running one each.
const scanSince = shareLatest(() => listSockets(['tcp', 'udp']));

const holdsPort = async (t) =>
  (await scanSince(Date.now() - 100)).some((l) => l.pid === t.pid && l.port === t.port && l.protocol === t.protocol);

/** @returns {Promise<string>} how the target was stopped, for reporting. */
export async function freeTarget(t, force, scope = 'holder') {
  return t.kind === 'container' ? stopContainer(t.id, force) : killPid(t.pid, force, () => holdsPort(t), scope);
}

/**
 * After stopping one process: who still holds (or already took over) the ports it had, if anyone.
 * Other targets of this run are left out, they report for themselves.
 * @param {Target[]} held the ports of the stopped process
 * @param {Target[]} targets everything being freed
 */
export async function remainingHolders(held, targets) {
  const others = new Set(targets.filter((t) => t.kind === 'process' && t.pid !== held[0].pid).map((t) => t.pid));
  const slots = new Set(held.map(slot));
  for (const t of targets) if (t.kind === 'container') slots.delete(slot(t));
  return (await scanSince(Date.now())).filter((l) => slots.has(slot(l)) && !others.has(l.pid));
}
