// A stand-in for whisper.cpp's whisper-cli: checks its arguments, then prints
// what the real one prints for a short clip. "-f <file>" whose name has "fail" in it exits 1.
import fs from "node:fs";

const args = process.argv.slice(2);
const arg = (k) => args[args.indexOf(k) + 1];
const wav = fs.readFileSync(arg("-f"));
if (!fs.existsSync(arg("-m"))) {
  console.error("error: failed to load model");
  process.exit(1);
}
if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF") {
  console.error("error: failed to read WAV file");
  process.exit(2);
}
const seconds = (wav.length - 44) / 32000;
console.log("");
console.log(`[00:00:00.000 --> 00:00:0${Math.min(9, Math.floor(seconds / 2))}.000]   Hello from the meeting (${arg("-l")}).`);
console.log("[00:00:02.000 --> 00:00:03.000]   [BLANK_AUDIO]");
console.log(`[00:00:03.000 --> 00:00:05.500]   We decided to ship on Friday.`);
