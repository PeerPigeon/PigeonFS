// A closed connection gives its UDP ports back, even an ICE transport werift's own close() left running
// (Dec 27: the iMac's server held all 120 ports of its range with 12 peers, so no other server could link).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installWebRtc } from '../src/node/webrtc.ts';

const LOW = 40500, HIGH = 40599;
const used = () => readFileSync('/proc/net/udp', 'utf8').split('\n').filter((l) => {
  const p = parseInt((l.trim().split(/\s+/)[1] ?? ':').split(':')[1] ?? '0', 16);
  return p >= LOW && p <= HIGH;
}).length;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('closing a connection frees its ports, including an ICE transport left open', { skip: process.platform !== 'linux' && 'counts sockets in /proc' }, async () => {
  await installWebRtc({ ports: [LOW, HIGH], publicIp: null });
  const PC = (globalThis as unknown as { RTCPeerConnection: new (c?: object) => any }).RTCPeerConnection;
  const pc = new PC({});
  pc.createDataChannel('x');
  await pc.setLocalDescription(await pc.createOffer());
  for (let i = 0; i < 40 && !used(); i++) await wait(50);
  assert.ok(used() > 0, 'the offer bound ports from the range');
  // As in the stuck connections: the ICE transport survives werift's close (here: close does nothing to it).
  const ice = pc.iceTransports[0];
  const realStop = ice.stop.bind(ice);
  let stops = 0;
  ice.stop = () => { stops++; return stops === 1 ? Promise.resolve() : realStop(); };
  await pc.close();
  await wait(1_500);
  assert.equal(used(), 0, 'every port of the range is free again');
});
