#!/usr/bin/env node
// Stands in for ffmpeg in the decoder's tests: passes its input through unchanged.
import process from "node:process";

process.stdin.pipe(process.stdout);
