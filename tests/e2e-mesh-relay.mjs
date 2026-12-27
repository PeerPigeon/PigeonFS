// A storage server whose machine's relay only its own network reaches (mesh mode behind a router) is listed on
// the bootstrap relays too, and tells its owner about that relay (PeerPigeon storage spec §10.4), so the
// relay shows in the owner's Console. Two private relays stand in: 18801 is the machine's own (not in any
// federation), 18802 the "bootstrap" one the Console is on. The real server process runs.
//   node --import tsx tests/e2e-mesh-relay.mjs   (needs peerpigeon 1.2.59 or later for the report)
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PeerPigeonNode } from 'peerpigeon';
import { generateRandomPair, signMessage } from 'unsea';

let ok = true;
const check = (cond, msg) => { console.log(`${cond ? 'ok' : 'FAIL'} - ${msg}`); if (!cond) ok = false; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const log = (m) => console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', m);
const kids = [];
const run = (cmd, args, env = {}) => { const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); kids.push(p); let out = ''; p.stdout.on('data', (b) => { out += b; }); p.stderr.on('data', (b) => { out += b; }); return { p, out: () => out }; };
const relay = (port) => run(process.execPath, ['node_modules/freertc/scripts/node-relay.mjs'], { PORT: String(port), HOST: '127.0.0.1', FREERTC_FEDERATION: 'off', FREERTC_DATA_DIR: `/tmp/e2e-relay-${port}` });

try {
  relay(18801); relay(18802);
  await sleep(4000);
  const owner = await generateRandomPair();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pfs-mesh-'));
  const server = run(process.execPath, ['--import', 'tsx', 'src/node/server.ts', '--dir', dir, '--no-page', '--ice-ports', 'off', '--signal', 'ws://127.0.0.1:18801/ws', '--owner', owner.pub],
    { FREERTC_PORT: '18801', PIGEONFS_PUBLIC_SIGNAL: 'ws://127.0.0.1:18802/ws', HOME: dir });
  for (let i = 0; i < 80 && !/also listed on the bootstrap relays/.test(server.out()); i++) await sleep(500);
  check(/also listed on the bootstrap relays/.test(server.out()), 'the server says it is also listed on the bootstrap relays');

  // The Console's side: a node on the "bootstrap" relay only.
  const consoleNode = new PeerPigeonNode({ networkId: 'peerpigeon-console', sessionId: 'global', signalingServer: 'ws://127.0.0.1:18802/ws', automaticSignalingServer: false, minPeers: 0, maxPeers: 3, storage: {} });
  await consoleNode.start();
  let link = null;
  for (let i = 0; i < 60 && !link; i++) { link = consoleNode.storageServers ?? null; if (!link) await sleep(250); }
  let ids = [];
  for (let i = 0; i < 60 && !ids.length; i++) { ids = link ? await link.knownServers() : []; if (!ids.length) await sleep(500); }
  check(ids.length === 1, `the Console's node finds the server on the bootstrap relay (${ids.length})`);
  const answer = ids[0] ? await link.serverStats(ids[0], (text) => signMessage(text, owner.priv), 30000) : null;
  log(`raw: ${answer === null ? 'null (not reached)' : Object.keys(answer).join(',')}`);
  log(`answer: owner ${answer?.owner === owner.pub ? 'is the owner' : 'NOT'}, machine ${JSON.stringify(answer?.machine ?? null).replace(/"id":"[0-9a-f]+"/, '"id":"…"')}`);
  check(answer?.owner === owner.pub, 'it names its owner');
  check(answer?.machine?.relay?.federated === false, 'it reports its relay, not in the federation');
  const health = await fetch('http://127.0.0.1:18801/health').then((r) => r.json());
  check(answer?.machine?.relay?.id === health.node_id, 'the relay reported is the one on its machine');
  check(/^ws:\/\/\d+\.\d+\.\d+\.\d+:18801\/ws$/.test(answer?.machine?.relay?.url ?? ''), 'with its address on this network');
  const stranger = await generateRandomPair();
  const theirs = ids[0] ? await link.serverStats(ids[0], (text) => signMessage(text, stranger.priv), 10000) : null;
  check(theirs && theirs.machine === undefined, 'someone else is not told');
  await consoleNode.destroy?.();
} finally {
  for (const k of kids) k.kill('SIGTERM');
}
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
