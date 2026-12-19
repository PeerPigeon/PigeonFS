import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { installWebRtc, UDP_BUFFER_BYTES } from '../src/node/webrtc.ts';
const require = createRequire(import.meta.url);

// The kernel's own cap (Linux doubles what is asked, up to twice this).
const cap = (() => { try { return Number(readFileSync('/proc/sys/net/core/rmem_max', 'utf8')); } catch { return null; } })();

test('UDP sockets made after installWebRtc, by name from "dgram" as werift\'s ESM build does, get the larger buffers', async () => {
  await installWebRtc();
  // The same binding werift's lib/index.mjs uses: `import { createSocket } from "dgram"`.
  const { createSocket } = await import('node:dgram');
  const socket = createSocket('udp4');
  await new Promise<void>((r) => socket.bind(0, '127.0.0.1', r));
  await new Promise((r) => setImmediate(r));
  const now = socket.getRecvBufferSize();
  socket.close();
  const want = cap === null ? UDP_BUFFER_BYTES : Math.min(UDP_BUFFER_BYTES, cap);
  assert.ok(now >= want, `receive buffer ${now} (asked ${UDP_BUFFER_BYTES}; system cap ${cap})`);
});

test('werift itself: the sockets of a real connection get the larger buffers', async () => {
  await installWebRtc();
  const seen: number[] = [];
  const dgram = require('node:dgram') as typeof import('node:dgram');
  const proto = Object.getPrototypeOf(dgram.createSocket('udp4'));
  const bind = proto.bind;
  proto.bind = function (this: import('node:dgram').Socket, ...args: unknown[]) {
    this.once('listening', () => setImmediate(() => { try { seen.push(this.getRecvBufferSize()); } catch { /* closed */ } }));
    return bind.apply(this, args);
  };
  try {
    const A = new RTCPeerConnection(), B = new RTCPeerConnection();
    A.onicecandidate = (e) => { if (e.candidate) void B.addIceCandidate(e.candidate); };
    B.onicecandidate = (e) => { if (e.candidate) void A.addIceCandidate(e.candidate); };
    const ch = A.createDataChannel('t');
    await A.setLocalDescription(await A.createOffer());
    await B.setRemoteDescription(A.localDescription!);
    await B.setLocalDescription(await B.createAnswer());
    await A.setRemoteDescription(B.localDescription!);
    await new Promise<void>((r) => { if (ch.readyState === 'open') r(); else ch.onopen = () => r(); });
    A.close(); B.close();
  } finally { proto.bind = bind; }
  const want = cap === null ? UDP_BUFFER_BYTES : Math.min(UDP_BUFFER_BYTES, cap);
  assert.ok(seen.length > 0, 'werift bound sockets');
  assert.ok(seen.every((n) => n >= want), `werift's sockets: ${seen.join(', ')} (want at least ${want})`);
});

test('UDP sockets made after installWebRtc through the module object (werift\'s CJS build) get the larger receive buffer', async () => {
  const before = dgram.createSocket('udp4');
  await new Promise<void>((r) => before.bind(0, '127.0.0.1', r));
  const plain = before.getRecvBufferSize();
  before.close();
  await installWebRtc();
  // werift's way: the module object's createSocket, looked up at each call.
  const socket = (require('node:dgram') as typeof dgram).createSocket('udp4');
  await new Promise<void>((r) => socket.bind(0, '127.0.0.1', r));
  await new Promise((r) => setImmediate(r));
  const now = socket.getRecvBufferSize();
  socket.close();
  const want = cap === null ? UDP_BUFFER_BYTES : Math.min(UDP_BUFFER_BYTES, cap);
  assert.ok(now >= want, `receive buffer ${now} (a plain socket before: ${plain}; asked ${UDP_BUFFER_BYTES}; system cap ${cap})`);
});

test('werift still links and carries data with them (a data channel, both ends in this process)', async () => {
  await installWebRtc();
  const A = new RTCPeerConnection(), B = new RTCPeerConnection();
  A.onicecandidate = (e) => { if (e.candidate) void B.addIceCandidate(e.candidate); };
  B.onicecandidate = (e) => { if (e.candidate) void A.addIceCandidate(e.candidate); };
  const got = new Promise<number>((resolve) => {
    let bytes = 0;
    B.ondatachannel = (e) => { e.channel.onmessage = (m) => { bytes += (m.data as ArrayBuffer | Buffer).byteLength ?? (m.data as Buffer).length; if (bytes >= 8 * 60000) resolve(bytes); }; };
  });
  const ch = A.createDataChannel('t');
  await A.setLocalDescription(await A.createOffer());
  await B.setRemoteDescription(A.localDescription!);
  await B.setLocalDescription(await B.createAnswer());
  await A.setRemoteDescription(B.localDescription!);
  await new Promise<void>((r) => { if (ch.readyState === 'open') r(); else ch.onopen = () => r(); });
  for (let i = 0; i < 8; i++) ch.send(Buffer.alloc(60000, i));
  assert.equal(await got, 8 * 60000);
  A.close(); B.close();
});
