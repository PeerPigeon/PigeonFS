/**
 * WebRTC and WebSocket for PeerPigeon in Node (werift and ws), installed as
 * the browser globals PeerPigeon and the FreeRTC client expect.
 */
import { createRequire, syncBuiltinESMExports } from 'node:module';

/**
 * Every UDP socket here (werift's) asks for this much receive and send buffer. Linux's default receive
 * buffer is 208 KiB, and werift reads its packets in JavaScript: a page sending a file comes in bursts the
 * event loop can't always drain in time, the kernel drops the rest, and the page's congestion control
 * slows to a crawl. Measured Dec 18 on the Mini's VM: 6,490,311 datagrams dropped for a full receive
 * buffer (1 in 27), and pages' uploads to PigeonFS at about 150 kB/s while downloads ran at 2.7 MB/s.
 * The kernel caps what is asked at net.core.rmem_max / wmem_max (4 MiB in the VM) and doubles it.
 */
export const UDP_BUFFER_BYTES = 4 * 1024 * 1024;
let buffersSet = false;
/** Bigger buffers for every UDP socket made from now on, in this process (once). */
export function enlargeUdpBuffers(bytes = UDP_BUFFER_BYTES): void {
  if (buffersSet) return;
  buffersSet = true;
  // werift's ESM build (what `import('werift')` loads) imports `createSocket` from "dgram" by name; its CJS
  // build looks it up on the module object. Replaced on the object, then synced into the named export
  // (syncBuiltinESMExports), it reaches both. Without the sync it reached neither of werift's sockets (found
  // Dec 18, after 8eb3b61 shipped without it).
  const dgram = createRequire(import.meta.url)('node:dgram') as typeof import('node:dgram');
  const make = dgram.createSocket;
  (dgram as { createSocket: typeof dgram.createSocket }).createSocket = ((...args: Parameters<typeof dgram.createSocket>) => {
    const socket = make(...args);
    socket.once('listening', () => {
      try { socket.setRecvBufferSize(bytes); } catch { /* kept at the system's size */ }
      try { socket.setSendBufferSize(bytes); } catch { /* kept at the system's size */ }
    });
    return socket;
  }) as typeof dgram.createSocket;
  syncBuiltinESMExports();
}
const WEBRTC_GLOBALS = [
  'RTCCertificate', 'RTCDataChannel', 'RTCDataChannelEvent', 'RTCDtlsTransport', 'RTCError', 'RTCIceCandidate',
  'RTCIceTransport', 'RTCPeerConnection', 'RTCPeerConnectionIceEvent', 'RTCSctpTransport', 'RTCSessionDescription',
];

/**
 * ice: the UDP port range every connection takes its port from, this machine's address on its network,
 * and the public address to offer with each port (ice-ports.ts): reachable from any network.
 */
export async function installWebRtc(ice: { ports?: [number, number] | null; publicIp?: string | null } = {}): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocket !== 'function') g.WebSocket = (await import('ws')).WebSocket;
  if (typeof g.RTCPeerConnection === 'function') return;
  enlargeUdpBuffers();
  const werift = (await import('werift')) as unknown as Record<string, unknown>;
  for (const name of WEBRTC_GLOBALS) if (g[name] === undefined && werift[name] !== undefined) g[name] = werift[name];
  const Base = werift.RTCPeerConnection as new (config?: Record<string, unknown>) => object;
  g.RTCPeerConnection = class PigeonFsPeerConnection extends Base {
    /**
     * Closed for good: also stops every ICE transport, now and for a minute after (Dec 27, the iMac's server held
     * all 120 of its UDP ports with 12 peers: 106 of its connections were closed, still "connecting", ICE done,
     * both sockets open, because werift's close() never reached their ICE transports, so no server could link).
     */
    async close(): Promise<void> {
      const self = this as unknown as { iceTransports?: Array<{ stop(): Promise<void> }> };
      const stopIce = () => { for (const t of self.iceTransports ?? []) void t.stop().catch(() => {}); };
      // Set first, so they run even if werift's close never returns. An offer or answer still being handled can
      // make its ICE transport after the close: stopped too.
      for (const ms of [1_000, 5_000, 15_000, 60_000]) (setTimeout(stopIce, ms) as { unref?: () => void }).unref?.();
      try { await (Base.prototype as unknown as { close(): Promise<void> }).close.call(this); } catch { /* closed as far as it goes */ }
      stopIce();
    }

    constructor(config: Record<string, unknown> = {}) {
      super({
        ...config,
        iceCandidatePoolSize: 0,
        ...(ice.ports ? {
          icePortRange: ice.ports,
          // Every IPv4 address here and the public one, a port each from the range, every socket on all
          // interfaces. Not one chosen address: on a VM (Lima on the Mini) the first is the VM's own private
          // network, and sockets bound there never heard the router's forwarded packets, nor the network's.
          iceUseIpv6: false,
          ...(ice.publicIp ? { iceAdditionalHostAddresses: [ice.publicIp] } : {}),
        } : {}),
      });
    }
  };
}
