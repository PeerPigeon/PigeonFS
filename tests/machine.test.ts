// What PigeonFS tells its owner about its machine (PeerPigeon storage spec §10.4): the relay there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { localRelayHealth, machineReport } from '../src/node/server.ts';

const fakeRelay = async (health: Record<string, unknown>) => {
  const srv = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(health)); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { port: String((srv.address() as { port: number }).port), close: () => new Promise((r) => srv.close(r)) };
};

test('a relay only its network reaches: not federated, reported with its address on this network', async () => {
  const r = await fakeRelay({ ok: true, version: '0.6.11', peers: 3, relay_url: 'ws://127.0.0.1:8788/ws', node_id: 'abc', bootstrap_urls: [] });
  try {
    assert.equal((await localRelayHealth(r.port))?.federated, false);
    const m = await machineReport(r.port) as { host: string; relay: Record<string, unknown> };
    assert.ok(m.host);
    assert.equal(m.relay.id, 'abc');
    assert.equal(m.relay.federated, false);
    assert.equal(m.relay.peers, 3);
    assert.match(String(m.relay.url), new RegExp(`^ws://\\d+\\.\\d+\\.\\d+\\.\\d+:${r.port}/ws$`));
  } finally { await r.close(); }
});

test('a federated relay: reported with its public address', async () => {
  const r = await fakeRelay({ ok: true, version: '0.6.11', peers: 30, relay_url: 'wss://abc.example.com:8443/ws', node_id: 'abc' });
  try {
    assert.equal((await localRelayHealth(r.port))?.federated, true);
    assert.equal(((await machineReport(r.port)) as { relay: { url: string } }).relay.url, 'wss://abc.example.com:8443/ws');
  } finally { await r.close(); }
});

test('no relay on this machine: nothing to report', async () => {
  assert.equal(await machineReport('1'), null);
});
