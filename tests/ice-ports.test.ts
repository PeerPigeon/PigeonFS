// Reachable from any network (src/node/ice-ports.ts): WebRTC on a fixed UDP range, with the public address
// offered as a host candidate on ports from it.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { DEFAULT_ICE_PORTS, openIcePorts, parseIcePorts } from '../src/node/ice-ports.ts';
import { installWebRtc } from '../src/node/webrtc.ts';

// WebRTC (werift) can keep sockets and timers open after a test that failed or timed out, and then this
// file's process never ends: CI waited on it for hours with no output. End it once its tests are done.
after(() => { setTimeout(() => process.exit(), 1000).unref(); });

test('the range: 9445-9564 by default, "off" for any port, a bad one refused', () => {
  assert.deepEqual(parseIcePorts(undefined), DEFAULT_ICE_PORTS);
  assert.deepEqual(parseIcePorts('9600-9610'), [9600, 9610]);
  assert.equal(parseIcePorts('off'), null);
  assert.throws(() => parseIcePorts('80-90'));
  assert.throws(() => parseIcePorts('9610-9600'));
});

test('a connection offers the public address on a port from the range, and still opens', { timeout: 45_000 }, async () => {
  await installWebRtc({ ports: [9445, 9524], publicIp: '203.0.113.7' });
  const PC = (globalThis as unknown as { RTCPeerConnection: new (c: object) => any }).RTCPeerConnection;
  const a = new PC({ iceServers: [] }), b = new PC({ iceServers: [] });
  try {
    const candidates: string[] = [];
    a.onicecandidate = (e: any) => { if (e.candidate) { candidates.push(e.candidate.candidate); void b.addIceCandidate(e.candidate); } };
    b.onicecandidate = (e: any) => { if (e.candidate) void a.addIceCandidate(e.candidate); };
    const channel = a.createDataChannel('x');
    const got = new Promise<string>((resolve) => { b.ondatachannel = (e: any) => { e.channel.onmessage = (m: any) => resolve(String(m.data)); }; });
    channel.onopen = () => channel.send('hello');
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription);
    assert.equal(await Promise.race([got, new Promise((r) => setTimeout(() => r('timeout'), 15000))]), 'hello');
    const fields = candidates.map((c) => c.split(' '));
    assert.ok(fields.some((f) => f[4] === '203.0.113.7' && f[7] === 'host'), 'the public address, as a host candidate');
    // Every socket is opened on a port from the range: a host candidate's own port, and a reflexive one's local
    // port (rport). A reflexive candidate's own port is what a NAT chose, outside anyone's range (seen on
    // GitHub's runners).
    const inRange = (port: string) => Number(port) >= 9445 && Number(port) <= 9524;
    for (const f of fields) {
      const local = f[7] === 'host' ? f[5] : f[f.indexOf('rport') + 1];
      assert.ok(inRange(local), `local port ${local} in the range: ${f.join(' ')}`);
      assert.ok(!f[4].includes(':'), 'IPv4 only');
    }
  } finally {
    a.close(); b.close();
  }
});

test('the public candidate answers on every address here (a VM: not bound to its first, private one)', { timeout: 45_000 }, async () => {
  await installWebRtc({ ports: [9445, 9524], publicIp: '203.0.113.7' });
  const PC = (globalThis as unknown as { RTCPeerConnection: new (c: object) => any }).RTCPeerConnection;
  const a = new PC({ iceServers: [] }), b = new PC({ iceServers: [] });
  try {
    // b hears only a's public candidate, pointed at this machine's loopback: as a router forwarding the port
    // here would deliver it, on an address the socket was not opened for by name.
    a.onicecandidate = (e: any) => {
      const c = e.candidate?.candidate as string | undefined;
      if (c && c.split(' ')[4] === '203.0.113.7') void b.addIceCandidate({ candidate: c.replace(' 203.0.113.7 ', ' 127.0.0.1 '), sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex });
    };
    b.onicecandidate = (e: any) => { if (e.candidate) void a.addIceCandidate(e.candidate); };
    const channel = a.createDataChannel('x');
    const got = new Promise<string>((resolve) => { b.ondatachannel = (e: any) => { e.channel.onmessage = (m: any) => resolve(String(m.data)); }; });
    channel.onopen = () => channel.send('through the forward');
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription);
    assert.equal(await Promise.race([got, new Promise((r) => setTimeout(() => r('timeout'), 15000))]), 'through the forward');
  } finally {
    a.close(); b.close();
  }
});

test('a router that answers only NAT-PMP is asked that way for every port after the first', async () => {
  const asked: string[] = [];
  const mapping = { method: 'nat-pmp', externalIp: '203.0.113.7', close: async () => {} };
  const pm = {
    mapPort: async (o: { internalPort: number }) => { asked.push(`any ${o.internalPort}`); return mapping; },
    mapWithPmp: async (o: { internalPort: number }) => { asked.push(`pmp ${o.internalPort}`); return mapping; },
    isNonPublicIPv4: () => false,
  };
  const r = await openIcePorts([9700, 9703], () => {}, pm);
  assert.deepEqual(asked, ['any 9700', 'pmp 9701', 'pmp 9702', 'pmp 9703']);
  assert.equal(r.forwarded, 4);
  asked.length = 0;
  await openIcePorts([9700, 9702], () => {}, { ...pm, mapPort: async (o) => { asked.push(`any ${o.internalPort}`); return { ...mapping, method: 'upnp' }; } });
  assert.deepEqual(asked, ['any 9700', 'any 9701', 'any 9702']);
});
