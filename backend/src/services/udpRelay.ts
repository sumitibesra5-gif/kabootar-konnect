import crypto from 'crypto';
import dgram from 'dgram';
import { config } from '../config';
import { logSystem } from '../db/pool';

const MAGIC = Buffer.from('KBT1');
const TYPE_ECHO = 0x01;
const TYPE_REGISTER = 0x02;
const TYPE_RELAY = 0x03;

interface RelayPeer {
  roomId: string;
  peerTagHex: string;
  address: string;
  port: number;
  lastSeen: number;
}

export class KabootarUdpRelay {
  private socket: dgram.Socket;
  private authorizedPeers = new Map<string, RelayPeer>(); // key = `${roomTagHex}:${peerTagHex}`
  private stats = {
    echoRequests: 0,
    relayedPackets: 0,
    relayedBytes: 0,
  };

  constructor() {
    this.socket = dgram.createSocket('udp4');
  }

  public static tagFromId(id: string): Buffer {
    return crypto.createHash('sha256').update(id).digest().subarray(0, 8);
  }

  public authorizePeer(roomId: string, userId: string): { roomTagHex: string; peerTagHex: string } {
    const roomTagHex = KabootarUdpRelay.tagFromId(roomId).toString('hex');
    const peerTagHex = KabootarUdpRelay.tagFromId(userId).toString('hex');
    const key = `${roomTagHex}:${peerTagHex}`;
    if (!this.authorizedPeers.has(key)) {
      this.authorizedPeers.set(key, {
        roomId,
        peerTagHex,
        address: '',
        port: 0,
        lastSeen: 0,
      });
    }
    return { roomTagHex, peerTagHex };
  }

  public revokePeer(roomId: string, userId: string): void {
    const roomTagHex = KabootarUdpRelay.tagFromId(roomId).toString('hex');
    const peerTagHex = KabootarUdpRelay.tagFromId(userId).toString('hex');
    this.authorizedPeers.delete(`${roomTagHex}:${peerTagHex}`);
  }

  public revokeUserFromAllRooms(userId: string): void {
    const peerTagHex = KabootarUdpRelay.tagFromId(userId).toString('hex');
    for (const key of this.authorizedPeers.keys()) {
      if (key.endsWith(`:${peerTagHex}`)) {
        this.authorizedPeers.delete(key);
      }
    }
  }

  public getStats() {
    let activeEndpoints = 0;
    const now = Date.now();
    for (const peer of this.authorizedPeers.values()) {
      if (peer.port > 0 && now - peer.lastSeen < 60_000) activeEndpoints++;
    }
    return {
      ...this.stats,
      authorizedPeers: this.authorizedPeers.size,
      activeEndpoints,
      port: config.udpRelayPort,
    };
  }

  public start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.on('error', (err) => {
        void logSystem('error', 'udp-relay', 'UDP Relay socket error', { error: err.message });
        reject(err);
      });

      this.socket.on('message', (msg, rinfo) => {
        if (msg.length < 5 || !msg.subarray(0, 4).equals(MAGIC)) {
          return;
        }
        const packetType = msg.readUInt8(4);

        if (packetType === TYPE_ECHO) {
          this.stats.echoRequests += 1;
          const reply = Buffer.from(
            JSON.stringify({
              type: 'echo',
              address: rinfo.address,
              port: rinfo.port,
              ts: Date.now(),
            }),
          );
          this.socket.send(reply, rinfo.port, rinfo.address);
          return;
        }

        if (packetType === TYPE_REGISTER && msg.length >= 21) {
          const roomTagHex = msg.subarray(5, 13).toString('hex');
          const peerTagHex = msg.subarray(13, 21).toString('hex');
          const key = `${roomTagHex}:${peerTagHex}`;
          const peer = this.authorizedPeers.get(key);
          if (!peer) return; // Room isolation: reject unauthorized peers
          peer.address = rinfo.address;
          peer.port = rinfo.port;
          peer.lastSeen = Date.now();
          const ack = Buffer.concat([MAGIC, Buffer.from([TYPE_REGISTER, 0x01])]);
          this.socket.send(ack, rinfo.port, rinfo.address);
          return;
        }

        if (packetType === TYPE_RELAY && msg.length >= 29) {
          const roomTagHex = msg.subarray(5, 13).toString('hex');
          const targetTagHex = msg.subarray(13, 21).toString('hex');
          const senderTagHex = msg.subarray(21, 29).toString('hex');
          const senderPeer = this.authorizedPeers.get(`${roomTagHex}:${senderTagHex}`);
          const targetPeer = this.authorizedPeers.get(`${roomTagHex}:${targetTagHex}`);

          // Strict room isolation: both sender and target must be authorized inside the exact same room
          if (!senderPeer || !targetPeer) return;

          senderPeer.address = rinfo.address;
          senderPeer.port = rinfo.port;
          senderPeer.lastSeen = Date.now();

          if (targetPeer.port > 0 && targetPeer.address) {
            this.socket.send(msg, targetPeer.port, targetPeer.address);
            this.stats.relayedPackets += 1;
            this.stats.relayedBytes += msg.length;
          }
        }
      });

      this.socket.bind(config.udpRelayPort, () => {
        console.log(`Kabootar UDP Relay & NAT Traversal listening on udp://0.0.0.0:${config.udpRelayPort}`);
        resolve();
      });
    });
  }

  public stop(): void {
    try {
      this.socket.close();
    } catch {
      // Ignore close errors
    }
  }
}

export const udpRelay = new KabootarUdpRelay();
