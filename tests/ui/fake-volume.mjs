// A stand-in for notes-volume.exe in the UI tests (NOTES_VOLUME_HELPER), so a test
// run never depends on this PC's own volume. It prints whatever the test writes to
// FAKE_VOLUME ("<level> <muted>", e.g. "0.5 0") each time it changes, like the real
// helper, and logs to FAKE_VOLUME_LOG: "started", "said <what it printed>", "stopped".
import fs from "node:fs";

const log = (s) => fs.appendFileSync(process.env.FAKE_VOLUME_LOG, s + "\n");
log("started");
let last = "";
setInterval(() => {
  const file = process.env.FAKE_VOLUME;
  const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  if (now && now !== last) {
    console.log(now);
    log(`said ${now}`);
  }
  last = now;
}, 50);
process.stdin.resume();
process.stdin.on("end", () => {
  log("stopped");
  process.exit(0);
});
