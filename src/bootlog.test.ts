import assert from "node:assert/strict";
import { test } from "node:test";
import { BootLog, stepText } from "./bootlog.js";

function capture(isTTY: boolean) {
  let text = "";
  let t = 0;
  const log = new BootLog({ isTTY, write: (s: string) => (text += s) }, () => t, isTTY ? {} : { NO_COLOR: "1" });
  return { log, out: () => text, advance: (ms: number) => (t += ms) };
}

test("piped: Starting and Finished lines, as systemd prints them", () => {
  const { log, out, advance } = capture(false);
  log.step("Starting the sandbox");
  advance(4000);
  log.step("Installing slp");
  log.step("Installing slp"); // repeated polls change nothing
  advance(38_000);
  log.ok();
  log.ok("Reached target: agent sandbox");
  log.stop();
  assert.equal(
    out(),
    "         Starting the sandbox...\n" +
      "[  OK  ] Started the sandbox.\n" +
      "         Starting Installing slp...\n" +
      "[  OK  ] Finished Installing slp.\n" +
      "[  OK  ] Reached target: agent sandbox.\n",
  );
});

test("a failure is [FAILED] Failed to start, with the reason under it", () => {
  const { log, out } = capture(false);
  log.step("Installing slp");
  log.fail("install slp: could not install slp 1.2.56 || log: == setup|missing libfontconfig.so.1");
  log.stop();
  assert.equal(
    out(),
    "         Starting Installing slp...\n" +
      "[FAILED] Failed to start Installing slp.\n" +
      "         See 't5m status' for details.\n" +
      "         install slp: could not install slp 1.2.56\n" +
      "         log: == setup\n" +
      "         missing libfontconfig.so.1\n",
  );
});

test("in a terminal: a start job line in place, fitted to the width, cursor hidden", () => {
  let text = "";
  let t = 0;
  const log = new BootLog({ isTTY: true, columns: 60, write: (s: string) => (text += s) }, () => t, {}, "40min");
  log.step("GPU box: attaching the L4, disk and network in us-central1-a");
  t += 22_000;
  log.ok();
  log.stop();
  assert.match(text, /\x1b\[\?25l/);
  const job = text.split("\r\x1b[2K").find((l) => l.includes("A start job"))!;
  const visible = job.replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(visible.length <= 59, visible);
  assert.match(visible, /^\[\*     \] A start job is running for GPU box: .*… \(0s \/ 40min\)$/);
  assert.match(text, /\[\x1b\[1;32m  OK  \x1b\[0m\] Finished GPU box: attaching the L4, disk and network in us-central1-a\.\n/);
  assert.match(text, /\x1b\[\?25h$/);
});

test("setup progress becomes step text", () => {
  assert.equal(stepText("GPU box: pending booting your VM in us-central1-a", "pending"), "GPU box: booting your VM in us-central1-a");
  assert.equal(stepText("Installing slp", "pending"), "Installing slp");
  assert.equal(stepText(null, "pending"), "Waiting for the sandbox");
  assert.equal(stepText(null, "running"), null);
});
