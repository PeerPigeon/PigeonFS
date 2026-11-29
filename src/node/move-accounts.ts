/**
 * Moves the PigeonIdP accounts an older freertc relay kept (its identities.json) to the storage servers,
 * where accounts live now (pigeonidp/accounts). Relays keep no accounts any more.
 *
 *   npm run move-accounts -- <relay data folder or its identities.json> [--signal ws://127.0.0.1:8788/ws]
 *
 * Each record claims its name for the key that signed it, unless the name is claimed already (then it is
 * left as it is, and listed). A record carries no password or unsealed key, so nothing secret moves. Once
 * every record is in, the file is renamed identities.moved.json, so a second run does nothing.
 */
import { existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { PeerPigeonNode } from 'peerpigeon';
import { createAccountStore } from 'pigeonidp/accounts';
import { verifyAccountRecord } from 'pigeonidp/records';
import { installWebRtc } from './webrtc.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args.splice(i, 2)[1] : fallback;
};
const signal = flag('--signal', 'ws://127.0.0.1:8788/ws');
const given = args[0];
if (!given) {
  console.error('Usage: npm run move-accounts -- <relay data folder or identities.json> [--signal ws://127.0.0.1:8788/ws]');
  process.exit(2);
}
const file = existsSync(given) && statSync(given).isDirectory() ? path.join(given, 'identities.json') : given;
if (!existsSync(file)) {
  console.log(`Nothing to move: no ${file}.`);
  process.exit(0);
}

const saved = JSON.parse(readFileSync(file, 'utf8')) as { records?: unknown[] };
const records = [];
for (const record of Array.isArray(saved?.records) ? saved.records : []) {
  if (await verifyAccountRecord(record)) records.push(record as { alias: string; namespace: string; pub: string });
}
console.log(`${records.length} account record${records.length === 1 ? '' : 's'} in ${file}.`);
if (!records.length) process.exit(0);

await installWebRtc();
const node = new PeerPigeonNode({
  signalingServer: signal,
  automaticSignalingServer: false,
  networkId: 'pigeonidp-move',
  sessionId: 'accounts',
  storage: { dbName: 'pigeonidp-move' },
});
await node.start();
const until = Date.now() + 60_000;
while (!(await node.storageServers?.hasServers().catch(() => false)) && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
if (!(await node.storageServers?.hasServers().catch(() => false))) {
  console.error(`No storage server answered through ${signal}: is PigeonFS running? Nothing was moved.`);
  await node.destroy();
  process.exit(1);
}

const accounts = createAccountStore({ open: (room: string, options: { owner?: string; signingKeys?: { pub: string; priv: string } | null }) => node.openStorage(room, options) });
let moved = 0;
const failed: string[] = [];
const taken: string[] = [];
for (const record of records) {
  const name = `${record.alias} (${record.namespace})`;
  try {
    const result = await accounts.publish(record);
    if (result === 'taken') taken.push(name);
    else moved++;
  } catch (error) {
    failed.push(`${name}: ${(error as Error)?.message || error}`);
  }
}
await accounts.close();
await node.destroy();

console.log(`${moved} on the storage servers.`);
if (taken.length) console.log(`Claimed already by another key, left as they are: ${taken.join(', ')}`);
if (failed.length) {
  console.log(`Not moved (run again): ${failed.join('; ')}`);
  process.exit(1);
}
const done = path.join(path.dirname(file), 'identities.moved.json');
renameSync(file, done);
console.log(`Done: ${file} is now ${done}.`);
process.exit(0);
