/**
 * A PigeonFS storage server: keeps PeerPigeon storage for every room it is
 * among the closest servers for (any app's, any room's), the way a relay
 * carries their signaling. Peers find it through the relays (it announces the
 * role 'storage'), link to it over WebRTC, and move their records to it.
 *
 *   npm run server -- [--dir pigeonfs-server] [--signal ws://…] [--no-page] [--owner <account key>] [--page-days 7] [--proofs required] [--check-proofs] [--max-gb 10] [--ice-ports 9445-9564]
 *
 * --ice-ports (or PIGEONFS_ICE_PORTS): the UDP range browsers connect to, forwarded by the router (UPnP or
 * NAT-PMP) so a browser on any network reaches this server; "off" for any port (this network only).
 *
 * --max-gb (or PIGEONFS_MAX_GB) is the most it keeps: records and chunks together, 10 GB unless set; 0 for no
 * limit. A full server keeps what it has and takes no new record or chunk (a record it already has can still
 * be updated); the peers keep theirs on the room's other servers.
 *
 * --owner names the PigeonIdP account that runs it (kept in <dir>/owner.json, read on each ask, so it can
 * be changed while the server runs). Anyone can ask a server who its owner is; only that owner, signed in to
 * console.peerpigeon.io, gets its numbers.
 *
 * It serves the PigeonFS page as well (https, port 5173), unless --no-page.
 *
 * It never sees a room, a key or a value: each record is the room's own
 * ciphertext under a hashed slot. Records are kept in --dir, one folder per room (rooms/), and file chunks, sealed, under blobs/.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { DEFAULT_SIGNALING_SERVERS, PeerPigeonNode, discoverSignalingRelays, type RoomHistory, type RoomStatsStore, type ServerRecord, type ServerRecordStore } from 'peerpigeon';
import { installWebRtc } from './webrtc.ts';
import { openIcePorts, parseIcePorts } from './ice-ports.ts';
import { chooseServerDir } from './where.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const HEX = /^[0-9a-f]{64}$/;
// A room: 64 hex, or 'o' and 64 hex for a room only one key writes to (PeerPigeon's owned rooms).
const ROOM = /^o?[0-9a-f]{64}$/;

/**
 * Records in a folder: <dir>/rooms/<room>/<slot>.json, written whole or not at
 * all. An index of every room is kept in memory, read once at start.
 */
export const DEFAULT_MAX_GB = 10;
export class StoreFull extends Error { constructor() { super('full'); } }

export async function fsRecordStore(dir: string, options: { maxBytes?: number } = {}): Promise<ServerRecordStore & { usage(): { bytes: number; max: number }; counted: Promise<void>; recordsChecked: Promise<void>; flush(): void }> {
  // 0 (or less): no limit.
  const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_MAX_GB * 2 ** 30);
  const roomsDir = path.join(dir, 'rooms');
  await mkdir(roomsDir, { recursive: true });
  const index = new Map<string, Map<string, ServerRecord>>();
  const blobsDir = path.join(dir, 'blobs');
  await mkdir(blobsDir, { recursive: true });
  const blobSizes = new Map<string, number>();
  // Read many files at once: one after another, 24k records and 10k chunks took two minutes on a drive the
  // VM reaches over its shared folder, and the server was not listed until they were in.
  const many = async <T>(items: T[], each: (item: T) => Promise<void>, at = 64) => {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(at, items.length) }, async () => { while (next < items.length) await each(items[next++]); }));
  };
  // The chunks are counted after the server starts, not before (Dan, Dec 26: "8 fucking minutes? why!?"): one
  // file per chunk, 377,000 on the Mini's USB drive, took about two minutes to list and minutes more to size,
  // and nothing was served meanwhile. A chunk is read from its file whether counted yet or not; only the size
  // limit, the list of chunks and dropping expired ones need the count, and those wait for it (`counted`).
  let isCounted = false;
  const counted: Promise<void> = (async () => {
    // Let the server start first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const sub of await readdir(blobsDir).catch(() => [] as string[])) {
      const names = (await readdir(path.join(blobsDir, sub)).catch(() => [] as string[])).filter((name) => HEX.test(name));
      await many(names, async (name) => {
        if (blobSizes.has(name)) return; // put since the start
        const size = (await stat(path.join(blobsDir, sub, name)).catch(() => null))?.size;
        if (size != null && !blobSizes.has(name)) blobSizes.set(name, size);
      });
    }
    isCounted = true;
  })();
  const recordSizes = new Map<string, number>();
  const used = () => { let n = 0; for (const b of blobSizes.values()) n += b; for (const b of recordSizes.values()) n += b; return n; };
  const fits = (more: number) => maxBytes === 0 || used() + more <= maxBytes;
  // Every record is its own file too, and reading them was the other slow part of a start: 27,716 files took
  // two minutes on the Mini's USB drive (Dec 26). So on a stop the index is also written as one file,
  // records-index.json: a start reads that and serves at once, then reads the record files in the background
  // and takes from them anything the index file missed. The record files stay what counts; the index file is
  // only a quicker way to start.
  const indexFile = path.join(dir, 'records-index.json');
  const changed = new Set<string>(); // room/slot put or removed since the start: newer than either copy
  const readRecordFiles = async () => {
    const rooms = new Map<string, Map<string, { rec: ServerRecord; size: number }>>();
    const files: [string, string][] = [];
    for (const room of await readdir(roomsDir).catch(() => [] as string[])) {
      if (!ROOM.test(room)) continue;
      rooms.set(room, new Map());
      for (const name of await readdir(path.join(roomsDir, room)).catch(() => [] as string[])) if (name.endsWith('.json')) files.push([room, name]);
    }
    await many(files, async ([room, name]) => {
      try {
        const text = await readFile(path.join(roomsDir, room, name), 'utf8');
        const rec = JSON.parse(text) as ServerRecord;
        rooms.get(room)!.set(rec.slot, { rec, size: Buffer.byteLength(text) });
      } catch { /* a torn file: skipped */ }
    });
    return rooms;
  };
  // Written only on a stop (flush), never while running: on the Mini the index is 88 MB, and writing it a
  // moment after every change rewrote 88 MB every few seconds (Dec 26). A start that uses it deletes it, so
  // after a crash there is none and the record files are read first, as before.
  const indexText = () => {
    const rooms: Record<string, ServerRecord[]> = {};
    for (const [room, m] of index) rooms[room] = [...m.values()];
    return JSON.stringify({ v: 1, clean: true, rooms });
  };
  const fromIndexFile = await readFile(indexFile, 'utf8').then((t) => {
    const v = JSON.parse(t) as { v?: number; clean?: boolean; rooms?: Record<string, ServerRecord[]> };
    if (v?.v !== 1 || v.clean !== true || !v.rooms || typeof v.rooms !== 'object') return false;
    for (const [room, recs] of Object.entries(v.rooms)) {
      if (!ROOM.test(room) || !Array.isArray(recs)) continue;
      const m = new Map<string, ServerRecord>();
      for (const rec of recs) {
        if (!rec || typeof rec.slot !== 'string') continue;
        m.set(rec.slot, rec);
        recordSizes.set(`${room}/${rec.slot}`, Buffer.byteLength(JSON.stringify(rec)));
      }
      index.set(room, m);
    }
    return true;
  }, () => false);
  const takeFromFiles = (rooms: Awaited<ReturnType<typeof readRecordFiles>>) => {
    for (const [room, m] of rooms) {
      let have = index.get(room);
      if (!have) index.set(room, (have = new Map()));
      for (const [slot, { rec, size }] of m) {
        const key = `${room}/${slot}`;
        if (changed.has(key)) continue;
        have.set(slot, rec);
        recordSizes.set(key, size);
      }
    }
    // In the index file but no longer a file (and not put since): gone.
    for (const [room, have] of index) {
      for (const slot of [...have.keys()]) {
        const key = `${room}/${slot}`;
        if (!changed.has(key) && !rooms.get(room)?.has(slot)) { have.delete(slot); recordSizes.delete(key); }
      }
      if (!have.size && !rooms.has(room)) index.delete(room);
    }
  };
  let recordsChecked: Promise<void>;
  if (fromIndexFile) {
    // Used up: a crash from here on finds none and reads the record files first.
    await unlink(indexFile).catch(() => {});
    recordsChecked = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      takeFromFiles(await readRecordFiles());
    })();
  } else {
    takeFromFiles(await readRecordFiles());
    recordsChecked = Promise.resolve();
  }
  // A room's pages store's pages expire unless renewed (PeerPigeon's pages storage): when each was put or last
  // renewed, in leases.json (written a moment after a change). A blob not in it is kept for good.
  const leasesFile = path.join(dir, 'leases.json');
  const leases = new Map<string, number>(Object.entries(await readFile(leasesFile, 'utf8').then((t) => JSON.parse(t) as Record<string, number>, () => ({}))));
  let leasesTimer: ReturnType<typeof setTimeout> | null = null;
  const saveLeases = () => {
    leasesTimer ??= setTimeout(async () => {
      leasesTimer = null;
      const tmp = `${leasesFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(Object.fromEntries(leases))).catch(() => {});
      await rename(tmp, leasesFile).catch(() => {});
    }, 2000);
    (leasesTimer as { unref?: () => void }).unref?.();
  };
  const clearedFile = path.join(dir, 'cleared.json');
  const cleared: Record<string, number> = await readFile(clearedFile, 'utf8').then((t) => JSON.parse(t), () => ({}));
  return {
    async get(room, slot) { return index.get(room)?.get(slot) ?? null; },
    async put(rec) {
      if (!ROOM.test(rec.room) || !HEX.test(rec.slot)) throw new Error('bad record');
      const text = JSON.stringify(rec), key = `${rec.room}/${rec.slot}`;
      // Full: a new record is refused; one it has is still updated (an app's state moves on).
      if (!recordSizes.has(key) && !fits(Buffer.byteLength(text))) throw new StoreFull();
      const folder = path.join(roomsDir, rec.room);
      await mkdir(folder, { recursive: true });
      const file = path.join(folder, `${rec.slot}.json`), tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
      recordSizes.set(key, Buffer.byteLength(text));
      let m = index.get(rec.room);
      if (!m) index.set(rec.room, (m = new Map()));
      m.set(rec.slot, rec);
      changed.add(key);
    },
    async list(room, tag) { return [...(index.get(room)?.values() ?? [])].filter((r) => !tag || r.tag === tag); },
    async rooms() { return [...index.keys()]; },
    // Blobs (file chunks, model parts), sealed: <dir>/blobs/<first two of the address>/<address>.
    async getBlob(address) {
      if (!HEX.test(address)) return null;
      try { return new Uint8Array(await readFile(path.join(blobsDir, address.slice(0, 2), address))); } catch { return null; }
    },
    async putBlob(address, sealed) {
      if (!HEX.test(address)) throw new Error('bad address');
      if (blobSizes.has(address)) return;
      // With a limit, whether it fits needs every chunk counted.
      if (maxBytes > 0) await counted;
      if (blobSizes.has(address)) return;
      if (!fits(sealed.length)) throw new StoreFull();
      const folder = path.join(blobsDir, address.slice(0, 2));
      await mkdir(folder, { recursive: true });
      const file = path.join(folder, address), tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, sealed);
      await rename(tmp, file);
      blobSizes.set(address, sealed.length);
    },
    // Not counted yet: the chunks counted so far (the rest are placed on a later round).
    async blobs() { return [...blobSizes.keys()]; },
    // Whether each is here, without reading it: what another server asks before it copies its own (PeerPigeon's storage
    // spec §17.2). Before the chunks are counted, the disk says.
    async hasBlobs(addresses: string[]) {
      if (isCounted) return addresses.map((a) => blobSizes.has(a));
      return Promise.all(addresses.map((a) => blobSizes.has(a) || (HEX.test(a) ? stat(path.join(blobsDir, a.slice(0, 2), a)).then(() => true, () => false) : false)));
    },
    async leaseBlob(address, at) { if (HEX.test(address)) { leases.set(address, at); saveLeases(); } },
    async keepBlob(address) { if (leases.delete(address)) saveLeases(); },
    // Not counted yet: leases.json still says which chunks are leased.
    async blobLease(address) { return blobSizes.has(address) || !isCounted ? (leases.get(address) ?? null) : null; },
    async dropExpiredBlobs(before) {
      await counted;
      const gone: string[] = [];
      for (const [address, at] of leases) {
        if (at >= before) continue;
        await unlink(path.join(blobsDir, address.slice(0, 2), address)).catch(() => {});
        leases.delete(address);
        blobSizes.delete(address);
        gone.push(address);
      }
      if (gone.length) saveLeases();
      return gone;
    },
    async blobUsage() { let bytes = 0; for (const n of blobSizes.values()) bytes += n; return { count: blobSizes.size, bytes }; },
    // Cleared by the owner (the console's Stored data): each record's file moves to
    // <dir>/removed/<time>/<room>/, so it can be put back. Erased (an owned room's owner taking it down, as
    // Jot's Stop publishing does): the file is deleted, nothing kept. Either way, when each record was
    // cleared is kept in cleared.json (its slot's hash and a time, no content), so an old copy that another
    // server or peer still has is not taken again.
    async remove(room, slots, at, options?: { erase?: boolean }) {
      if (!ROOM.test(room)) return 0;
      // A record the index file missed is still found and moved.
      await recordsChecked;
      const erase = options?.erase === true;
      const aside = path.join(dir, 'removed', new Date().toISOString().replace(/[:.]/g, '-'), room);
      let moved = 0;
      for (const slot of slots) {
        if (!HEX.test(slot)) continue;
        cleared[`${room}:${slot}`] = Math.max(at, cleared[`${room}:${slot}`] ?? 0);
        if (!index.get(room)?.has(slot)) continue;
        if (erase) await unlink(path.join(roomsDir, room, `${slot}.json`)).catch(() => {});
        else {
          await mkdir(aside, { recursive: true });
          await rename(path.join(roomsDir, room, `${slot}.json`), path.join(aside, `${slot}.json`)).catch(() => {});
        }
        index.get(room)!.delete(slot);
        recordSizes.delete(`${room}/${slot}`);
        changed.add(`${room}/${slot}`);
        moved++;
      }
      if (index.get(room)?.size === 0) index.delete(room);
      const tmp = `${clearedFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(cleared));
      await rename(tmp, clearedFile);
      return moved;
    },
    async clearedAt(room, slot) { return cleared[`${room}:${slot}`] ?? 0; },
    usage() { return { bytes: used(), max: maxBytes }; },
    counted,
    recordsChecked,
    // On a stop: the index file, marked clean, so the next start serves from it at once.
    flush() {
      try {
        const tmp = `${indexFile}.${process.pid}.tmp`;
        writeFileSync(tmp, indexText());
        renameSync(tmp, indexFile);
      } catch { /* the next start reads the record files */ }
    },
  };
}

const OWNER = /^[\w-]{20,100}\.[\w-]{20,100}$/;

/**
 * Where a server on a mesh-only relay is also listed: the federated relays on machines (local relays with a
 * wss name, from the DNS directory, not this machine's own) first, then the bootstrap relays. The cloud
 * relays alone were not enough: on Dec 27 every one of them was over Cloudflare's daily limit (Error 1027),
 * and the server could be found nowhere.
 */
export async function publicRelays(port: string): Promise<string[]> {
  const own = (await localRelayHealth(port))?.health.node_id;
  const found = await discoverSignalingRelays({ bootstrapServer: DEFAULT_SIGNALING_SERVERS[0], fallbackServers: DEFAULT_SIGNALING_SERVERS.slice(1), timeoutMs: 5000 }).catch(() => []);
  const onMachines = found.filter((r) => r.kind === 'local' && !r.tunnelOnly && /^wss:\/\//.test(r.url) && !/\/t\//.test(r.url) && r.nodeId !== own).map((r) => r.url);
  return [...new Set([...onMachines, ...DEFAULT_SIGNALING_SERVERS])];
}

/** The relay on this machine (its /health), or null: whether it is in the federation, and what it says. */
export async function localRelayHealth(port: string): Promise<{ federated: boolean; health: Record<string, unknown> } | null> {
  const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Record<string, unknown> | null;
  if (!health || health.ok !== true) return null;
  const url = typeof health.relay_url === 'string' ? health.relay_url : '';
  return { federated: /^wss:\/\//.test(url) || (/^ws:\/\//.test(url) && !/^ws:\/\/(127\.|localhost|\[::1\])/.test(url)), health };
}

/**
 * What this server tells its owner about its machine (PeerPigeon storage spec §10.4): the relay here, so a
 * relay only its own network can reach still shows in the owner's Console. Null when there is none.
 */
export async function machineReport(port: string): Promise<Record<string, unknown> | null> {
  const got = await localRelayHealth(port);
  if (!got) return null;
  const h = got.health;
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? null;
  return {
    host: hostname().split('.')[0],
    relay: {
      id: typeof h.node_id === 'string' ? h.node_id : null,
      version: typeof h.version === 'string' ? h.version : null,
      peers: typeof h.peers === 'number' ? h.peers : null,
      federated: got.federated,
      url: got.federated ? h.relay_url : lan ? `ws://${lan}:${port}/ws` : null,
    },
  };
}

/** The account that runs the server: PIGEONFS_OWNER, else <dir>/owner.json. */
export function ownerOf(dir: string): string | null {
  const env = process.env.PIGEONFS_OWNER?.trim();
  if (env && OWNER.test(env)) return env;
  try {
    const owner = JSON.parse(readFileSync(path.join(dir, 'owner.json'), 'utf8'))?.owner;
    return typeof owner === 'string' && OWNER.test(owner) ? owner : null;
  } catch {
    return null;
  }
}

/**
 * The keys whose passes the owner took back (console.peerpigeon.io, on taking someone out of the team), kept
 * in <dir>/revoked.json so a restart keeps them.
 */
export function revokedIn(dir: string): { has(member: string): boolean; set(member: string, revoked: boolean): void } {
  const file = path.join(dir, 'revoked.json');
  let list: string[] = [];
  try { const v = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(v)) list = v.filter((x) => typeof x === 'string'); } catch { /* none yet */ }
  const keys = new Set(list);
  return {
    has: (member) => keys.has(member),
    set: (member, revoked) => {
      if (revoked) keys.add(member); else keys.delete(member);
      writeFileSync(file, `${JSON.stringify([...keys], null, 2)}\n`, { mode: 0o600 });
    },
  };
}

/**
 * Whose writers' list is whose (PeerPigeon's storage spec §20.11): for each account's key, the first list this server
 * saw of it, in <dir>/lists.json. One that is there is never changed. A file that can't be read is set aside, and the
 * server learns the lists again from the records it has.
 */
export function listsIn(dir: string): { get(pub: string): string | undefined; set(pub: string, list: string): void } {
  const file = path.join(dir, 'lists.json');
  const known = new Map<string, string>();
  let text: string | null = null;
  try { text = readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (text !== null) {
    try {
      for (const [pub, list] of Object.entries(JSON.parse(text) as Record<string, unknown>)) if (typeof list === 'string') known.set(pub, list);
    } catch {
      const aside = `${file}.unreadable-${Date.now()}`;
      renameSync(file, aside);
      console.error(`lists.json could not be read: kept as ${aside}, and learned again from the records here.`);
    }
  }
  return {
    get: (pub) => known.get(pub),
    set: (pub, list) => {
      if (known.has(pub)) return;
      known.set(pub, list);
      // Written whole beside it, then put in its place: a stop halfway leaves the one before.
      writeFileSync(`${file}.new`, `${JSON.stringify(Object.fromEntries(known), null, 2)}\n`, { mode: 0o600 });
      renameSync(`${file}.new`, file);
    },
  };
}

/**
 * How many were in each room this server keeps, over time (counts only, by the room's hashed id), kept in
 * <dir>/stats/<room>.json so the console's graphs survive a restart.
 */
export function roomStatsIn(dir: string): RoomStatsStore {
  const folder = path.join(dir, 'stats');
  const fileOf = (room: string) => path.join(folder, `${room.replace(/[^0-9a-z]/gi, '')}.json`);
  return {
    async load(room) {
      try { const v = JSON.parse(await readFile(fileOf(room), 'utf8')); return v && Array.isArray(v.minutes) ? (v as RoomHistory) : null; } catch { return null; }
    },
    async save(room, history) {
      await mkdir(folder, { recursive: true });
      const file = fileOf(room);
      await writeFile(`${file}.tmp`, JSON.stringify(history));
      await rename(`${file}.tmp`, file);
    },
  };
}

async function main(): Promise<void> {
  const dir = await chooseServerDir(arg('dir'));
  const owner = arg('owner');
  // How many days a room pages store's page is kept when nobody uses it (PeerPigeon's default: 7).
  const pageDays = Number(arg('page-days') ?? process.env.PIGEONFS_PAGE_DAYS ?? 0);
  // The most it keeps (GB; 0: no limit).
  const maxText = arg('max-gb') ?? process.env.PIGEONFS_MAX_GB?.trim() ?? '';
  const maxGB = maxText === '' ? DEFAULT_MAX_GB : Number(maxText);
  if (!Number.isFinite(maxGB) || maxGB < 0) throw new Error('--max-gb (PIGEONFS_MAX_GB): a number of GB, 0 for no limit');
  if (owner !== undefined) {
    if (!OWNER.test(owner)) throw new Error('--owner: the account key console.peerpigeon.io shows');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'owner.json'), `${JSON.stringify({ v: 1, owner, at: Date.now() }, null, 2)}\n`, { mode: 0o600 });
    console.log('This server is yours now: it shows up in console.peerpigeon.io.');
  }
  // Reachable from any network: WebRTC on a fixed UDP range the router forwards here (ice-ports.ts).
  const icePorts = parseIcePorts(arg('ice-ports') ?? process.env.PIGEONFS_ICE_PORTS);
  const opened = icePorts ? await openIcePorts(icePorts, (line) => console.log(line)) : null;
  await installWebRtc({ ports: icePorts, publicIp: opened?.publicIp ?? null });
  // A relay on this machine, when there is one, so the server is listed where the peers here look first.
  let signal = arg('signal');
  if (!signal) {
    const port = process.env.FREERTC_PORT ?? '8788';
    const up = await fetch(`http://127.0.0.1:${port}/stats`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok).catch(() => false);
    if (up) { signal = `ws://127.0.0.1:${port}/ws`; console.log(`Using the relay on this machine (${signal}).`); }
  }
  const store = await fsRecordStore(dir, { maxBytes: maxGB * 2 ** 30 });
  const relayPort = process.env.FREERTC_PORT ?? '8788';
  // 'required': what a person with a writers' list writes, clears or erases is taken only when that list says so
  // (PeerPigeon's storage spec §9.4, §20.11, §20.12). Only once every app that writes here is on PeerPigeon 1.2.66 or
  // newer and gives storage its whole key pair; without it nothing is refused for want of a list.
  const proofs = arg('proofs') ?? process.env.PIGEONFS_PROOFS?.trim() ?? '';
  if (proofs && proofs !== 'required' && proofs !== 'transition') throw new Error('--proofs (PIGEONFS_PROOFS): transition or required');
  const serverOptions = { ...(proofs ? { proofs: proofs as 'transition' | 'required' } : {}), lists: listsIn(dir), owner: () => ownerOf(dir), revoked: revokedIn(dir), roomStats: roomStatsIn(dir), machine: () => machineReport(relayPort), ...(pageDays > 0 ? { pageDays } : {}) };
  const server = PeerPigeonNode.storageServer(signal ? { signalingServer: signal, automaticSignalingServer: false } : {}, store, serverOptions);
  await server.start();
  // --check-proofs (PIGEONFS_CHECK_PROOFS=1): says once, a minute after starting, how ready the records here are for
  // --proofs required. Changes nothing.
  if (process.argv.includes('--check-proofs') || process.env.PIGEONFS_CHECK_PROOFS === '1') {
    (setTimeout(() => void server.checkProofs().then((n) => console.log(`Writers' lists: ${n.proven} records proven, ${n.unproven} not in their owner's list, ${n.unknown} could not be told, ${n.noList} of owners with no list.`),
      (e) => console.error("Writers' lists: the check failed:", e instanceof Error ? e.message : e)), 60_000) as { unref?: () => void }).unref?.();
  }
  // On this machine's relay, and that relay only its own network can reach (mesh mode behind a router):
  // listed on PeerPigeon's bootstrap relays too, by a second node with the same records, so its owner's
  // Console and everyone else's apps find it. Outgoing links only: nothing is asked of the router for it.
  let publicServer: { close(): Promise<void> } | null = null;
  if (signal && /^ws:\/\/127\.0\.0\.1:/.test(signal)) {
    void (async () => {
      // A relay that federates says so within a few seconds of starting (its relay_url becomes public).
      for (let i = 0; i < 12; i++) {
        if ((await localRelayHealth(relayPort))?.federated) return;
        await new Promise((r) => setTimeout(r, 2500));
      }
      // PIGEONFS_PUBLIC_SIGNAL (comma-separated): other relays instead, for tests.
      const relays = process.env.PIGEONFS_PUBLIC_SIGNAL ? process.env.PIGEONFS_PUBLIC_SIGNAL.split(',') : await publicRelays(relayPort);
      const s = PeerPigeonNode.storageServer({ signalingServer: relays[0], signalingServers: relays.slice(1), automaticSignalingServer: false }, store, serverOptions);
      await s.start();
      publicServer = s;
      console.log('The relay on this machine is not in the federation: also listed on the bootstrap relays, so the Console and apps elsewhere find this server.');
    })().catch((error) => console.log(`Not listed on the bootstrap relays: ${error?.message ?? error}`));
  }
  const gb = (n: number) => `${(n / 2 ** 30).toFixed(n < 2 ** 30 ? 2 : 1)} GB`;
  { const u = store.usage(); console.log(`PigeonFS storage server is up; keeping records in ${dir} (${u.max ? gb(u.max) : 'no limit'}; counting the chunks).`); }
  const countStart = Date.now();
  void store.counted.then(async () => {
    const u = store.usage(), b = await store.blobUsage?.();
    console.log(`Chunks counted: ${b?.count ?? 0} in ${Math.round((Date.now() - countStart) / 1000)} s; ${gb(u.bytes)} of ${u.max ? gb(u.max) : 'no limit'} kept.`);
  });
  // The page too, from the same command (--no-page to leave it out).
  if (!process.argv.includes('--no-page')) {
    try {
      const { createServer } = await import('vite');
      // Prebundle dependencies afresh each start: a PeerPigeon reinstalled from GitHub keeps its version number,
      // so Vite's cache would otherwise keep serving the old one to the page.
      const page = await createServer({ configFile: path.resolve(import.meta.dirname, '../../vite.config.ts'), optimizeDeps: { force: true } });
      await page.listen();
      const urls = page.resolvedUrls;
      // This machine (localhost) and its addresses on the network; not the other names for this machine.
      const local = (urls?.local ?? []).filter((u) => new URL(u).hostname === 'localhost');
      for (const u of [...local, ...(urls?.network ?? [])]) console.log(`Page: ${u}?network=pigeonfs&room=main`);
    } catch (e) {
      console.log(`The page could not start (${(e as Error).message}); the server runs without it.`);
    }
  }
  let last = '';
  setInterval(async () => {
    const s = await server.stats();
    const u = store.usage();
    const full = u.max && u.bytes >= u.max ? '; FULL: takes nothing new (raise PIGEONFS_MAX_GB)' : '';
    const line = `${s.rooms} room${s.rooms === 1 ? '' : 's'}, ${s.records} record${s.records === 1 ? '' : 's'}, ${s.blobs} chunk${s.blobs === 1 ? '' : 's'} (${(s.blobBytes / 1e6).toFixed(1)} MB); ${gb(u.bytes)} of ${u.max ? gb(u.max) : 'no limit'}${full}; linked to ${s.servers} server${s.servers === 1 ? '' : 's'} and ${s.clients} peer${s.clients === 1 ? '' : 's'}`;
    if (line !== last) { console.log(line); last = line; }
  }, 3000).unref();
  // Ctrl+C always stops it: closing gets 3 s at most, and a second Ctrl+C stops it at once.
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('Stopping… (Ctrl+C again to stop now)');
    setTimeout(() => process.exit(0), 3000).unref();
    store.flush();
    await Promise.all([server.close().catch(() => {}), publicServer?.close().catch(() => {}), opened?.close()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main().catch((e) => { console.error(e); process.exit(1); });
