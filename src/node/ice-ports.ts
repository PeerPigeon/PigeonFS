/**
 * Reachable from any network. Browsers link to this server over WebRTC, and there is never a TURN server
 * (relays only introduce peers). A server behind a home router answered only from the router's own network:
 * from elsewhere a browser heard of it and never connected ("storage servers heard of: 1, connected: 0",
 * Dec 13). So its WebRTC takes ports from one fixed UDP range, asks the router to forward that range here
 * (UPnP, then NAT-PMP: freertc's portmap, as the relay does for its direct port), and offers the router's
 * public address with each port as a candidate, so a browser anywhere can reach it.
 *
 *   --ice-ports 9445-9524 (PIGEONFS_ICE_PORTS): the range; "off" for any port, as before.
 *   PIGEONFS_PUBLIC_IP: the public address, when the router can't be asked (a server provider's machine,
 *   whose firewall then opens the range by hand).
 */
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_ICE_PORTS: [number, number] = [9445, 9524];

/** "9445-9524" → [9445, 9524]; "off" → null. */
export function parseIcePorts(text: string | undefined): [number, number] | null {
  const value = (text ?? '').trim();
  if (value === '') return DEFAULT_ICE_PORTS;
  if (value === 'off') return null;
  const m = /^(\d{2,5})(?:-(\d{2,5}))?$/.exec(value);
  const low = Number(m?.[1]), high = Number(m?.[2] ?? m?.[1]);
  if (!m || low < 1024 || high > 65535 || high < low) throw new Error('--ice-ports (PIGEONFS_ICE_PORTS): a UDP port range such as 9445-9524, or off');
  return [low, high];
}

/** This machine's address on its network (the one the router forwards to). */
export function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
  }
  return null;
}

type Mapping = { externalIp?: string | null; close(): Promise<void> };
type PortMap = { mapPort(o: { internalPort: number; externalPort: number; protocol: 'UDP'; description: string; log?: (line: string) => void }): Promise<Mapping | null>; isNonPublicIPv4(ip: string): boolean };

/** freertc's port mapping (not in its exports: loaded from its folder, found through its package.json). */
async function portmap(): Promise<PortMap | null> {
  try {
    const require = createRequire(import.meta.url);
    const dir = path.dirname(require.resolve('freertc/package.json'));
    return (await import(pathToFileURL(path.join(dir, 'src/direct/portmap.js')).href)) as PortMap;
  } catch { return null; }
}

/**
 * Ask the router to forward every port of the range here. Resolves with the public address (the router's,
 * or PIGEONFS_PUBLIC_IP), how many ports it forwarded, and close() to take the forwards back.
 */
export async function openIcePorts(range: [number, number], log: (line: string) => void = () => {}): Promise<{ publicIp: string | null; forwarded: number; total: number; close(): Promise<void> }> {
  const total = range[1] - range[0] + 1;
  const given = process.env.PIGEONFS_PUBLIC_IP?.trim() || null;
  const pm = await portmap();
  const mappings: Mapping[] = [];
  let publicIp = given;
  // The first port alone: no router answering means none will, so the rest isn't asked (3 s, not minutes).
  const first = pm ? await pm.mapPort({ internalPort: range[0], externalPort: range[0], protocol: 'UDP', description: `pigeonfs webrtc ${range[0]}` }).catch(() => null) : null;
  if (pm && first) {
    mappings.push(first);
    if (!publicIp && first.externalIp && !pm.isNonPublicIPv4(first.externalIp)) publicIp = first.externalIp;
    const ports = Array.from({ length: total - 1 }, (_, i) => range[0] + 1 + i);
    // A few at a time: some routers drop a burst of requests.
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, ports.length) }, async () => {
      while (next < ports.length) {
        const port = ports[next++];
        const m = await pm.mapPort({ internalPort: port, externalPort: port, protocol: 'UDP', description: `pigeonfs webrtc ${port}` }).catch(() => null);
        if (m) { mappings.push(m); if (!publicIp && m.externalIp && !pm.isNonPublicIPv4(m.externalIp)) publicIp = m.externalIp; }
      }
    }));
  }
  if (mappings.length) log(`The router forwards UDP ${range[0]}-${range[1]} here (${mappings.length} of ${total})${publicIp ? `; public address ${publicIp}` : ''}.`);
  else log(`No router forwarded UDP ${range[0]}-${range[1]} (no UPnP or NAT-PMP answer). Browsers on other networks reach this server only if that range is forwarded here by hand, or opened in the server provider's firewall${given ? '' : ', with PIGEONFS_PUBLIC_IP set'}.`);
  return { publicIp, forwarded: mappings.length, total, async close() { await Promise.all(mappings.map((m) => m.close().catch(() => {}))); } };
}
