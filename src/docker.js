import { execAsync } from './exec.js';

const docker = (args) => execAsync('docker', args, { timeout: 3000 });

// `docker stop` waits up to 10 s for the container to exit before it kills it, so stopping needs far
// more room than listing. It is still bounded: a wedged daemon must not freeze pk forever.
const STOP_TIMEOUT_MS = 30_000;

/**
 * Only a daemon on this machine publishes this machine's ports. A remote context (DOCKER_HOST or
 * `docker context use` pointing at tcp:// or ssh://) would match a port number to a container on
 * another host and stop the wrong one.
 */
export function isLocalEndpoint(endpoint) {
  if (/^(unix|npipe):/i.test(endpoint)) return true;
  try {
    const { protocol, hostname } = new URL(endpoint);
    return protocol === 'tcp:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

/**
 * List host ports published by running Docker containers, with their protocol (tcp, udp, or sctp).
 * Returns [] when Docker is not installed, the daemon is not reachable, or it is not on this machine.
 * @returns {Promise<{ port: number, protocol: string, id: string, name: string, image: string, address: string }[]>}
 */
export async function listContainerPorts() {
  try {
    const endpoint = (await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])).trim();
    if (!isLocalEndpoint(endpoint)) return [];
    return parseDockerPs(await docker(['ps', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}']));
  } catch {
    return [];
  }
}

/** Parse `docker ps` rows like: `a1b2c3\tweb\tnginx:1.27\t0.0.0.0:8080->80/tcp, :::8080->80/tcp, 0.0.0.0:5353->53/udp` */
export function parseDockerPs(out) {
  const results = [];
  for (const line of out.split(/\r?\n/)) {
    const [id, name, image = '', ports = ''] = line.split('\t');
    // The id ends up as an argument of `docker stop`; only a hex id is accepted so it can never look like a flag.
    if (!/^[0-9a-f]+$/i.test(id) || !name) continue;
    const seen = new Set();
    for (const mapping of ports.split(', ')) {
      // greedy: ":::8080->" gives address "::". The container side ends in /tcp, /udp or /sctp.
      const m = mapping.match(/^(.*):(\d+)(?:-(\d+))?->[\d-]+\/(\w+)$/);
      if (!m) continue;
      const start = Number(m[2]);
      const end = Number(m[3] ?? m[2]);
      const protocol = m[4].toLowerCase();
      for (let port = start; port <= end; port++) {
        if (seen.has(`${port}/${protocol}`)) continue;
        seen.add(`${port}/${protocol}`);
        results.push({ port, protocol, id, name, image, address: m[1] });
      }
    }
  }
  return results;
}

/** Host-side helper processes that forward traffic into containers. Killing them breaks Docker. */
export const isDockerProxy = (name = '') => /docker|vpnkit|wslrelay/i.test(name);

/**
 * Asynchronous so several containers stop at the same time and a slow one does not block the rest.
 * @returns {Promise<string>} how the container was stopped
 */
export async function stopContainer(id, force) {
  const verb = force ? 'kill' : 'stop';
  try {
    await execAsync('docker', [verb, id], { timeout: STOP_TIMEOUT_MS });
  } catch (err) {
    if (err.killed) throw new Error(`docker ${verb} did not finish within ${STOP_TIMEOUT_MS / 1000} s (is the Docker daemon responding?)`);
    throw err;
  }
  return `docker ${verb}`;
}
