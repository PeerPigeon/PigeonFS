/**
 * WebRTC and WebSocket for PeerPigeon in Node (werift and ws), installed as
 * the browser globals PeerPigeon and the FreeRTC client expect.
 */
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
  const werift = (await import('werift')) as unknown as Record<string, unknown>;
  for (const name of WEBRTC_GLOBALS) if (g[name] === undefined && werift[name] !== undefined) g[name] = werift[name];
  const Base = werift.RTCPeerConnection as new (config?: Record<string, unknown>) => object;
  g.RTCPeerConnection = class PigeonFsPeerConnection extends Base {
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
