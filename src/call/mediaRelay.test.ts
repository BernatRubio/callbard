import { createHash, createHmac } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { startMediaRelay, type MediaRelay } from "./mediaRelay.js";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
});

async function udpSocket(ip: string): Promise<Socket> {
  const socket = createSocket("udp4");
  open.push(socket);
  socket.bind(0, ip);
  await once(socket, "listening");
  return socket;
}

async function startRelay(): Promise<{ relay: MediaRelay; ip: string; port: number }> {
  const relay = await startMediaRelay(() => {});
  open.push(relay);
  const [, ip, port] = /^turn:([\d.]+):(\d+)\?transport=udp$/.exec(relay.url)!;
  return { relay, ip: ip!, port: Number(port) };
}

const attr = (type: number, value: number[]) => [type >> 8, type & 0xff, 0, value.length, ...value];

/** Sends a signed TURN request, as WebRTC does, and returns the type of the answer. */
async function request(socket: Socket, to: { ip: string; port: number }, login: MediaRelay, type: number, attrs: number[]) {
  const key = createHash("md5").update(`${login.username}:callbard:${login.password}`).digest();
  const length = attrs.length + 24;
  const msg = Buffer.from([type >> 8, type & 0xff, length >> 8, length & 0xff, 0x21, 0x12, 0xa4, 0x42, ...Array(12).fill(7), ...attrs]);
  const signature = createHmac("sha1", key).update(msg).digest();
  socket.send(Buffer.concat([msg, Buffer.from(attr(0x0008, [...signature]))]), to.port, to.ip);
  const [answer] = (await once(socket, "message")) as [Buffer];
  return answer.readUInt16BE(0);
}

it("sends a media packet to the call server twice and anything else once", async () => {
  const { relay, ip, port } = await startRelay();
  const bot = await udpSocket(ip);
  const server = await udpSocket(ip);
  const received: string[] = [];
  server.on("message", (m) => received.push(m.toString("hex")));

  expect(await request(bot, { ip, port }, relay, 0x0003, attr(0x0019, [17, 0, 0, 0]))).toBe(0x0103); // Allocate
  const serverPort = server.address().port ^ 0x2112;
  const address = ip.split(".").map((byte, i) => Number(byte) ^ [0x21, 0x12, 0xa4, 0x42][i]!);
  const bind = [...attr(0x000c, [0x40, 0, 0, 0]), ...attr(0x0012, [0, 1, serverPort >> 8, serverPort & 0xff, ...address])];
  expect(await request(bot, { ip, port }, relay, 0x0009, bind)).toBe(0x0109); // ChannelBind

  const media = Buffer.from([0x80, 111, ...Array(18).fill(1)]);
  const handshake = Buffer.from([22, 254, ...Array(18).fill(2)]); // DTLS
  const report = Buffer.from([0x80, 200, ...Array(18).fill(3)]); // RTCP
  for (const data of [media, handshake, report]) bot.send(Buffer.concat([Buffer.from([0x40, 0, 0, data.length]), data]), port, ip);
  await vi.waitFor(() => expect(received).toHaveLength(4));
  await sleep(60);
  expect(received.sort()).toEqual([handshake, media, media, report].map((m) => m.toString("hex")).sort());
});

it("refuses a client without the relay's password", async () => {
  const { relay, ip, port } = await startRelay();
  const stranger = await udpSocket(ip);
  expect(await request(stranger, { ip, port }, { ...relay, password: "guess" }, 0x0003, [])).toBe(0x0113);
});
