#!/usr/bin/env node
// Stands in for an ffmpeg that can't decode its input.
import process from "node:process";

process.stdin.resume();
process.stderr.write("pipe:0: Invalid data found when processing input\n");
process.exit(1);
