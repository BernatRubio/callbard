import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

/** Long enough that a short burst of loss doesn't hit both copies, short enough to arrive before its turn to play. */
const COPY_DELAY_MS = 40;

/** Only this machine can reach it, and unlike the machine's network address it never changes during a call. */
const RELAY_IP = "127.0.0.1";

/** A TURN server for the bot's own LiveKit connection that sends every media packet twice (ADR-0006). */
export interface MediaRelay {
  url: string;
  username: string;
  password: string;
  close(): Promise<void>;
}

/**
 * Starts a relay in its own thread, so that work on the main thread can't delay audio. Calls `onStopped` if the relay stops by itself: the connection through it is then dead.
 */
export async function startMediaRelay(onStopped: (err: Error) => void): Promise<MediaRelay> {
  const username = randomBytes(8).toString("hex");
  const password = randomBytes(16).toString("hex");
  const worker = new Worker(new URL(import.meta.url), { workerData: { relay: { username, password } } });
  const started = Promise.withResolvers<number>();
  let stopped = started.reject;
  let cause: unknown;
  worker.once("message", started.resolve);
  worker.once("error", (err) => (cause = err));
  worker.once("exit", () => stopped(new Error("the media relay stopped", { cause })));
  const port = await started.promise;
  stopped = onStopped;
  return {
    url: `turn:${RELAY_IP}:${port}?transport=udp`,
    username,
    password,
    close: async () => {
      stopped = () => {};
      await worker.terminate();
    },
  };
}

// --- The relay thread: the parts of TURN (RFC 8656, UDP over IPv4) that WebRTC uses.

const MAGIC_COOKIE = 0x2112a442;
const REALM = "callbard";
const LIFETIME_S = 600;

const ALLOCATE = 0x0003;
const REFRESH = 0x0004;
const CREATE_PERMISSION = 0x0008;
const CHANNEL_BIND = 0x0009;
const SEND_INDICATION = 0x0016;
const DATA_INDICATION = 0x0017;
const SUCCESS = 0x0100;
const ERROR = 0x0110;

const MESSAGE_INTEGRITY = 0x0008;
const ERROR_CODE = 0x0009;
const CHANNEL_NUMBER = 0x000c;
const LIFETIME = 0x000d;
const XOR_PEER_ADDRESS = 0x0012;
const DATA = 0x0013;
const REALM_ATTRIBUTE = 0x0014;
const NONCE = 0x0015;
const XOR_RELAYED_ADDRESS = 0x0016;
const XOR_MAPPED_ADDRESS = 0x0020;

interface Address {
  address: string;
  port: number;
}

/** One WebRTC connection's way out. It lasts until WebRTC releases it or the call ends. */
interface Allocation {
  socket: Socket;
  /** IP addresses WebRTC wants to exchange packets with. */
  permitted: Set<string>;
  peerOfChannel: Map<number, Address>;
  channelOfPeer: Map<string, number>;
  released?: boolean;
}

function uint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function attribute(type: number, value: Buffer): Buffer {
  const b = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(value.length, 2);
  value.copy(b, 4);
  return b;
}

function xorAddress({ address, port }: Address): Buffer {
  const b = Buffer.alloc(8);
  b[1] = 1; // IPv4
  b.writeUInt16BE(port ^ (MAGIC_COOKIE >>> 16), 2);
  b.writeUInt32BE((Buffer.from(address.split(".").map(Number)).readUInt32BE() ^ MAGIC_COOKIE) >>> 0, 4);
  return b;
}

function readXorAddress(b: Buffer | undefined): Address | undefined {
  if (b?.length !== 8 || b[1] !== 1) return undefined;
  return {
    address: uint32((b.readUInt32BE(4) ^ MAGIC_COOKIE) >>> 0).join("."),
    port: b.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16),
  };
}

/** Builds a TURN message, signed if given the key. */
function message(type: number, transactionId: Buffer, attributes: Buffer[], key?: Buffer): Buffer {
  const body = Buffer.concat(attributes);
  const head = Buffer.alloc(8);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(body.length + (key ? 24 : 0), 2); // a signature covers a length that includes itself
  head.writeUInt32BE(MAGIC_COOKIE, 4);
  const msg = Buffer.concat([head, transactionId, body]);
  return key ? Buffer.concat([msg, attribute(MESSAGE_INTEGRITY, createHmac("sha1", key).update(msg).digest())]) : msg;
}

/** Whether a packet is audio (RTP) and not RTCP, DTLS or STUN, told apart by their first bytes (RFC 7983, RFC 5761). */
function isMedia(packet: Buffer): boolean {
  return packet.length > 12 && packet[0]! >> 6 === 2 && !(packet[1]! >= 192 && packet[1]! <= 223);
}

/** Reads a STUN message's attributes, and whether it is signed with the key. Nothing after the signature counts. */
function parseStun(msg: Buffer, key: Buffer) {
  const attributes = new Map<number, Buffer>();
  const peers: Address[] = [];
  let signed = false;
  for (let at = 20; at + 4 <= msg.length && !signed; ) {
    const attributeType = msg.readUInt16BE(at);
    const length = msg.readUInt16BE(at + 2);
    const value = msg.subarray(at + 4, at + 4 + length);
    if (attributeType === MESSAGE_INTEGRITY) {
      const covered = Buffer.from(msg.subarray(0, at));
      covered.writeUInt16BE(at + 4, 2);
      const expected = createHmac("sha1", key).update(covered).digest();
      if (value.length !== expected.length || !timingSafeEqual(value, expected)) break;
      signed = true;
    }
    const peer = attributeType === XOR_PEER_ADDRESS && readXorAddress(value);
    if (peer) peers.push(peer);
    attributes.set(attributeType, value);
    at += 4 + Math.ceil(length / 4) * 4;
  }
  return { attributes, peers, signed };
}

function serve({ username, password }: { username: string; password: string }): void {
  const key = createHash("md5").update(`${username}:${REALM}:${password}`).digest();
  const nonce = randomBytes(12).toString("hex");
  const allocations = new Map<string, Allocation>();
  // An error on this socket is left to stop the thread, so that the bot learns its connection is dead.
  const server = createSocket("udp4");

  function sendToPeer(allocation: Allocation, packet: Buffer, peer: Address): void {
    if (!allocation.permitted.has(peer.address)) return;
    allocation.socket.send(packet, peer.port, peer.address);
    if (!isMedia(packet)) return;
    setTimeout(() => {
      if (!allocation.released) allocation.socket.send(packet, peer.port, peer.address);
    }, COPY_DELAY_MS);
  }

  function openAllocation(client: RemoteInfo): Allocation {
    const socket = createSocket("udp4");
    const allocation: Allocation = { socket, permitted: new Set(), peerOfChannel: new Map(), channelOfPeer: new Map() };
    socket.on("error", () => {}); // a packet that can't be sent is a lost packet; WebRTC notices a dead network
    socket.on("message", (packet, peer) => {
      if (!allocation.permitted.has(peer.address)) return;
      const channel = allocation.channelOfPeer.get(`${peer.address}:${peer.port}`);
      const wrapped =
        channel === undefined
          ? message(DATA_INDICATION, randomBytes(12), [attribute(XOR_PEER_ADDRESS, xorAddress(peer)), attribute(DATA, packet)])
          : Buffer.concat([uint32(channel * 0x10000 + packet.length), packet]);
      server.send(wrapped, client.port, client.address);
    });
    return allocation;
  }

  server.on("message", (msg, client) => {
    if (msg.length < 4) return;
    const clientId = `${client.address}:${client.port}`;
    const allocation = allocations.get(clientId);

    if (msg[0]! >> 6 === 1) {
      const peer = allocation?.peerOfChannel.get(msg.readUInt16BE(0));
      if (allocation && peer) sendToPeer(allocation, msg.subarray(4, 4 + msg.readUInt16BE(2)), peer);
      return;
    }

    if (msg.length < 20 || msg.readUInt32BE(4) !== MAGIC_COOKIE) return;
    const stun = parseStun(msg, key);
    // Indications are never signed; permissions decide what they may reach.
    if (msg.readUInt16BE(0) === SEND_INDICATION) {
      const packet = stun.attributes.get(DATA);
      if (allocation && packet && stun.peers[0]) sendToPeer(allocation, packet, stun.peers[0]);
      return;
    }
    handleRequest(msg, stun, client, clientId);
  });

  /** Carries out a request and answers it, refusing one that isn't signed. */
  function handleRequest(
    msg: Buffer,
    { attributes, peers, signed }: ReturnType<typeof parseStun>,
    client: RemoteInfo,
    clientId: string,
  ): void {
    const type = msg.readUInt16BE(0);
    const allocation = allocations.get(clientId);
    const answer = (kind: number, extra: Buffer[], signWith?: Buffer) =>
      server.send(message(type | kind, msg.subarray(8, 20), extra, signWith), client.port, client.address);
    const succeed = (extra: Buffer[] = []) => answer(SUCCESS, extra, key);
    const fail = (code: number, extra: Buffer[] = []) =>
      answer(ERROR, [attribute(ERROR_CODE, Buffer.from([0, 0, Math.floor(code / 100), code % 100])), ...extra]);

    if (!signed) {
      fail(401, [attribute(REALM_ATTRIBUTE, Buffer.from(REALM)), attribute(NONCE, Buffer.from(nonce))]);
    } else if (type === ALLOCATE && !allocation) {
      const created = openAllocation(client);
      allocations.set(clientId, created);
      created.socket.bind(0, () =>
        succeed([
          attribute(XOR_RELAYED_ADDRESS, xorAddress({ address: RELAY_IP, port: created.socket.address().port })),
          attribute(XOR_MAPPED_ADDRESS, xorAddress(client)),
          attribute(LIFETIME, uint32(LIFETIME_S)),
        ]),
      );
    } else if (!allocation || type === ALLOCATE) {
      fail(437); // allocation mismatch
    } else if (type === REFRESH) {
      const release = attributes.get(LIFETIME)?.equals(uint32(0));
      if (release) {
        allocations.delete(clientId);
        allocation.released = true;
        allocation.socket.close();
      }
      succeed([attribute(LIFETIME, uint32(release ? 0 : LIFETIME_S))]);
    } else if (type === CREATE_PERMISSION) {
      for (const peer of peers) allocation.permitted.add(peer.address);
      succeed();
    } else if (type === CHANNEL_BIND && peers[0] && attributes.get(CHANNEL_NUMBER)?.length === 4) {
      const [peer] = peers;
      const channel = attributes.get(CHANNEL_NUMBER)!.readUInt16BE(0);
      allocation.permitted.add(peer.address);
      allocation.peerOfChannel.set(channel, peer);
      allocation.channelOfPeer.set(`${peer.address}:${peer.port}`, channel);
      succeed();
    } else {
      fail(400);
    }
  }

  server.bind(0, RELAY_IP, () => parentPort!.postMessage(server.address().port));
}

// This module is also what the relay's thread runs. Vitest runs tests in worker threads too, hence the second check.
if (!isMainThread && workerData?.relay) serve(workerData.relay);
