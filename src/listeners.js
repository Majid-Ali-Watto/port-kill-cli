import { readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import process from 'node:process';
import { isValidPort } from './args.js';
import { execAsync } from './exec.js';

const run = (cmd, args) => execAsync(cmd, args, { timeout: 5000 });

/** Node 24+ names its main thread "MainThread" on Linux, which hides the program; use the executable's name. */
export function programName(pid, name) {
  if (name !== 'MainThread') return name;
  try {
    return basename(readlinkSync(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '');
  } catch {
    return name;
  }
}

const portOf = (addr = '') => {
  const port = Number(addr.slice(addr.lastIndexOf(':') + 1));
  return isValidPort(port) ? port : null;
};

// "127.0.0.53%lo:53" -> "127.0.0.53", "[::1]:3000" -> "[::1]", "*:3000" -> "*"
const addressOf = (addr = '') => addr.slice(0, addr.lastIndexOf(':')).replace(/%.*$/, '');

const WILDCARD = new Set(['*', '0.0.0.0', '[::]', '::']);
const isLoopback = (a) => /^(127\.|\[?::1\]?$|localhost$)/.test(a);
const breadth = (a) => (WILDCARD.has(a) ? 2 : isLoopback(a) ? 0 : 1);

/** Human label for who can reach a listening address. */
export const reach = (address = '') =>
  WILDCARD.has(address) ? 'all interfaces' : isLoopback(address) ? 'localhost only' : address;

/**
 * List every process listening on a TCP port or bound to a UDP port, in a single system call.
 * UDP has no "listening": a bound, unconnected socket is what receives on a port, so that is what
 * counts. Connected UDP sockets are clients (a DNS lookup, a QUIC connection) and are skipped.
 * @param {string[]} [protocols] 'tcp' and/or 'udp'
 * Linux also shows sockets whose process we may not see (another user's); those have pid null.
 * @returns {Promise<{ port: number, protocol: string, pid: number | null, name: string, address: string }[]>} sorted by port
 */
export async function listSockets(protocols = ['tcp']) {
  const raw = (await (process.platform === 'win32' ? listWindows() : listUnix(protocols))).filter((l) => protocols.includes(l.protocol));
  const merged = new Map();
  for (const l of raw) {
    const key = `${l.port}/${l.protocol}:${l.pid}`; // IPv4 + IPv6 sockets of the same process collapse to one entry
    const prev = merged.get(key);
    // keep the widest exposure, so *:3000 plus [::1]:3000 reports "all interfaces"
    if (!prev || breadth(l.address) > breadth(prev.address)) merged.set(key, l);
  }
  return [...merged.values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol) || a.pid - b.pid);
}

/**
 * Add the owning user and full command line to process targets (Linux/macOS, via one `ps` call).
 * Best effort: when ps is missing or fails, targets are returned without those fields.
 */
export async function addProcessDetails(targets) {
  const pids = [...new Set(targets.filter((t) => t.kind === 'process').map((t) => t.pid))];
  if (process.platform === 'win32' || pids.length === 0) return targets;

  let out;
  try {
    out = await run('ps', ['-ww', '-o', 'pid=,user=,args=', '-p', pids.join(',')]);
  } catch (err) {
    out = err.stdout ?? ''; // ps exits 1 when one pid already vanished but still prints the others
  }
  const info = new Map();
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (m) info.set(Number(m[1]), { user: m[2], command: m[3] });
  }
  return targets.map((t) => (t.kind === 'process' ? { ...t, ...info.get(t.pid) } : t));
}

// A tool that is missing, timed out or overflowed never looked at the ports. Any other failure is an
// answer (lsof exits 1 when nothing listens). Reporting "port is free" without having looked would be
// wrong, so when no tool could look, listing fails loudly instead of returning [].
const couldNotLook = (err) => err.killed || ['ENOENT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(err.code);

// One lsof call per protocol: combined with a TCP state filter (-sTCP:LISTEN), lsof drops -iUDP files.
// lsof exits 1 when it finds nothing; that is an answer, unlike a missing or timed-out lsof.
const LSOF_SELECT = { tcp: ['-iTCP', '-sTCP:LISTEN'], udp: ['-iUDP'] };
async function listLsof(protocols) {
  const lists = await Promise.all(protocols.map(async (protocol) => {
    let out;
    try {
      out = await run('lsof', ['-nP', ...LSOF_SELECT[protocol], '-F', 'pcPn']);
    } catch (err) {
      if (couldNotLook(err) || err.code !== 1) throw err;
      out = String(err.stdout ?? '');
    }
    return parseLsof(out);
  }));
  return lists.flat();
}
// -l lists listening TCP sockets and unconnected (bound) UDP sockets
const listSs = async (protocols) =>
  parseSs(await run('ss', [`-${protocols.includes('tcp') ? 't' : ''}${protocols.includes('udp') ? 'u' : ''}lnp`]), protocols[0])
    .map((l) => (l.pid ? { ...l, name: programName(l.pid, l.name) } : l));

// ss is about twice as fast as lsof, so Linux tries it first; lsof is the fallback (and the macOS tool).
async function listUnix(protocols) {
  const errors = [];
  for (const list of process.platform === 'linux' ? [listSs, listLsof] : [listLsof]) {
    try {
      return await list(protocols);
    } catch (err) {
      errors.push(err); // missing, or lsof's exit 1 for "nothing listens": try the next tool
    }
  }
  if (errors.every(couldNotLook)) {
    throw new Error('could not list listening ports: lsof/ss is missing or timed out (install lsof)');
  }
  return [];
}

async function listWindows() {
  const names = new Map();
  const pendingNames = run('tasklist', ['/FO', 'CSV', '/NH']).catch(() => ''); // names are optional
  // No catch: if netstat fails we have not seen the ports, and "port is free" would be a lie.
  // -ano lists TCP and UDP in one call; listListeners keeps the protocols asked for.
  const listeners = parseNetstat(await run('netstat', ['-ano']));
  for (const line of (await pendingNames).split(/\r?\n/)) {
    const m = line.match(/^"([^"]*)","(\d+)"/);
    if (m) names.set(Number(m[2]), m[1]);
  }
  return listeners.map((l) => ({ ...l, name: names.get(l.pid) ?? 'unknown' }));
}

/**
 * Parse `lsof -F pcPn` output: p<pid>, c<command>, then per socket P<protocol> and n<address>.
 * Without P lines (older callers) every socket is TCP. A UDP name with "->" is a connected client
 * socket (local->remote), not something serving the port, so it is skipped.
 */
export function parseLsof(out) {
  const results = [];
  let pid;
  let name = 'unknown';
  let protocol = 'tcp';
  for (const line of out.split(/\r?\n/)) {
    const value = line.slice(1);
    if (line[0] === 'p') pid = Number(value);
    else if (line[0] === 'c') name = value;
    else if (line[0] === 'P') protocol = value.toLowerCase();
    else if (line[0] === 'n') {
      if (value.includes('->') || !['tcp', 'udp'].includes(protocol)) continue;
      const port = portOf(value);
      if (port && pid) results.push({ port, protocol, pid, name, address: addressOf(value) });
    }
  }
  return results;
}

/**
 * Parse `ss -tlnp` / `-ulnp` / `-tulnp` output. With both -t and -u, ss adds a Netid column (tcp/udp)
 * first; with one of them there is none and every row is `protocol`.
 * Rows without pid info (other users' processes) get pid null.
 */
export function parseSs(out, protocol = 'tcp') {
  const results = [];
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    const netid = ['tcp', 'udp'].includes(cols[0]) ? cols[0] : null;
    const local = cols[netid ? 4 : 3];
    const port = portOf(local);
    if (!port) continue;
    const socket = { port, protocol: netid ?? protocol, address: addressOf(local) };
    const owners = parseSsUsers(line);
    if (owners.length === 0) results.push({ ...socket, pid: null, name: '' });
    for (const owner of owners) results.push({ ...socket, ...owner });
  }
  return results;
}

/**
 * Parse `users:(("node",pid=1,fd=3),("node",pid=2,fd=3))`. ss does not escape names, so a process called
 * `("x",pid=1` could pass for PID 1. Every entry must therefore match in full, back to back, up to the end
 * of the line, with a name of at most 15 characters (the kernel's limit): too short to hold a fake entry.
 */
function parseSsUsers(line) {
  const at = line.indexOf('users:((');
  if (at === -1) return [];
  const text = line.slice(at + 'users:('.length).trimEnd();
  const entry = /\("(.{1,15})",pid=(\d+),fd=\d+\)(?:,(?=\(")|(\)$))/y;
  const owners = [];
  for (let m; (m = entry.exec(text)); ) {
    owners.push({ pid: Number(m[2]), name: m[1] });
    if (m[3]) return owners;
  }
  return []; // not fully understood: name nobody rather than the wrong process
}

/** macOS lsof hides other users' sockets, netstat does not (but names no owner). Best effort, [] elsewhere. */
export async function listUnownedMac() {
  if (process.platform !== 'darwin') return [];
  return parseNetstatMac(await run('netstat', ['-an']).catch(() => ''));
}

/** Parse macOS `netstat -an`: `tcp4  0  0  127.0.0.1.631  *.*  LISTEN` and `udp4  0  0  *.5353  *.*`. */
export function parseNetstatMac(out) {
  const results = [];
  for (const line of out.split(/\r?\n/)) {
    const [proto, , , local = '', foreign, state] = line.trim().split(/\s+/);
    const protocol = proto.match(/^(tcp|udp)\d*$/)?.[1];
    if (!protocol || (protocol === 'tcp' ? state !== 'LISTEN' : foreign !== '*.*')) continue;
    const dot = local.lastIndexOf('.');
    const port = Number(local.slice(dot + 1));
    if (isValidPort(port)) results.push({ port, protocol, pid: null, name: '', address: local.slice(0, dot) });
  }
  return results;
}

/**
 * Parse `netstat -ano` TCP and UDP rows. A listening TCP socket has a foreign port of 0; checking
 * that instead of the "LISTENING" state keeps this working on non-English Windows. UDP rows have no
 * state column (`UDP  0.0.0.0:5353  *:*  77`) and every one is a bound socket.
 */
export function parseNetstat(out) {
  const results = [];
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    const [proto, local, foreign] = cols;
    let pidStr;
    if (proto === 'TCP' && foreign?.endsWith(':0')) pidStr = cols[4];
    else if (proto === 'UDP' && foreign === '*:*') pidStr = cols[3];
    else continue;
    const port = portOf(local);
    const pid = Number(pidStr);
    if (port && pid > 0) results.push({ port, protocol: proto.toLowerCase(), pid, address: addressOf(local) });
  }
  return results;
}
