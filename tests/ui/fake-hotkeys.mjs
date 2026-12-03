// A stand-in for notes-hotkeys.exe in the UI tests (NOTES_HOTKEYS_HELPER), so a
// test run never takes F8 and friends from the rest of the PC. It logs what it's
// told to FAKE_HOTKEYS_LOG, says every key is free, and "presses" a key when the
// test writes its id to FAKE_HOTKEYS_FIRE.
import fs from "node:fs";
import readline from "node:readline";

const log = (s) => fs.appendFileSync(process.env.FAKE_HOTKEYS_LOG, s + "\n");
log("started");
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  log(l);
  if (l === "keys" || l.startsWith("keys ")) for (const item of l.slice(5).split(",").filter(Boolean)) console.log(`ok ${item.split(":")[0]}`);
}).on("close", () => {
  log("stopped");
  process.exit(0);
});
setInterval(() => {
  const fire = process.env.FAKE_HOTKEYS_FIRE;
  if (!fs.existsSync(fire)) return;
  const id = fs.readFileSync(fire, "utf8").trim();
  fs.rmSync(fire);
  console.log(`press ${id}`);
}, 50);
