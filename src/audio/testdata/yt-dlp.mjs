#!/usr/bin/env node
// Stands in for yt-dlp in the decoder's tests. The URL, its last argument, says what to do:
//   fake://pcm/<n>        writes n s16le samples whose value is i % 30000, in uneven chunks, then exits 0
//   fake://fail/<message> prints "ERROR: <message>" to stderr and exits 1
//   fake://endless        writes silence until it is killed
import { Buffer } from "node:buffer";
import process from "node:process";
import { setImmediate, setInterval } from "node:timers";

const url = process.argv.at(-1) ?? "";
const [, kind, arg = ""] = /^fake:\/\/([^/]+)\/?(.*)$/.exec(url) ?? [];

if (kind === "pcm") {
  const samples = Number(arg);
  const all = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) all.writeInt16LE(i % 30000, i * 2);
  const sizes = [7, 1001, 1, 2501];
  let offset = 0;
  const writeNext = () => {
    if (offset >= all.length) return process.stdout.end();
    const size = sizes.shift() ?? all.length;
    process.stdout.write(all.subarray(offset, offset + size));
    offset += size;
    setImmediate(writeNext);
  };
  writeNext();
} else if (kind === "fail") {
  process.stderr.write(`[youtube] abc: Downloading webpage\nERROR: ${decodeURIComponent(arg)}\n`);
  process.exit(1);
} else if (kind === "endless") {
  setInterval(() => process.stdout.write(Buffer.alloc(3840)), 5);
} else {
  process.stderr.write(`ERROR: unknown fake URL ${url}\n`);
  process.exit(2);
}
