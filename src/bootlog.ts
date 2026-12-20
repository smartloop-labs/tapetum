// Boot progress the way a Linux machine shows it while starting (systemd):
//
//            Starting Installing slp...
//   [  OK  ] Finished Installing slp.
//            Starting GPU box: booting your VM in us-central1-a...
//   [ ***  ] A start job is running for GPU box: booting your VM (21s / 40min)
//
// In a terminal the running step's line animates in place and counts its
// seconds (cut to the terminal's width, so it never wraps); the cursor is
// hidden meanwhile. Piped, only the Starting and finished lines print.
// NO_COLOR turns the colours off.

const FRAMES = ["*     ", "**    ", "***   ", " ***  ", "  *** ", "   ***", "    **", "     *", "    **", "   ***", "  *** ", " ***  ", "***   ", "**    "];

export interface Out {
  isTTY?: boolean;
  columns?: number;
  write(s: string): unknown;
}

export class BootLog {
  private current: string | null = null;
  private started = 0;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tty: boolean;
  private readonly color: boolean;

  constructor(
    private readonly out: Out = process.stdout,
    private readonly now: () => number = Date.now,
    env: Record<string, string | undefined> = process.env,
    /** The longest a step may take, shown as systemd shows a job's limit. */
    private readonly limit = "no limit",
  ) {
    this.tty = Boolean(out.isTTY);
    this.color = this.tty && !("NO_COLOR" in env);
  }

  /** Start a step; the one before it is done. The same text again changes nothing. */
  step(text: string): void {
    if (text === this.current) return;
    if (this.current !== null) this.ok();
    this.current = text;
    this.started = this.now();
    this.frame = 0;
    this.out.write(`         ${starting(text)}...\n`);
    if (this.tty) {
      if (!this.timer) this.out.write("\x1b[?25l");
      this.draw();
      this.timer ??= setInterval(() => this.draw(), 150);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** The current step finished (or a step that took no time, when given text). */
  ok(text?: string): void {
    if (text !== undefined && text !== this.current) {
      if (this.current !== null) this.ok();
      this.line(this.paint("  OK  ", 32), `${text}.`);
      return;
    }
    if (this.current === null) return;
    const done = `${finished(this.current)}.`;
    this.current = null;
    this.line(this.paint("  OK  ", 32), done);
  }

  /** The current step failed: [FAILED], then why, indented under it. */
  fail(reason: string): void {
    const what = `Failed to start ${this.current ?? "t5m up"}.`;
    this.current = null;
    this.line(this.paint("FAILED", 31), what);
    this.out.write(`         See 't5m status' for details.\n`);
    for (const part of reason.split(/\s*\|+\s*|\n/).filter(Boolean)) {
      this.out.write(`         ${part}\n`);
    }
  }

  /** Stop animating (also call it when leaving early). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      if (this.tty) this.out.write("\x1b[?25h");
    }
    this.timer = null;
  }

  private draw(): void {
    if (this.current === null) return;
    const stars = this.paint(FRAMES[this.frame++ % FRAMES.length], 31);
    const secs = Math.round((this.now() - this.started) / 1000);
    const when = ` (${secs}s / ${this.limit})`;
    // Fit the terminal: the step's text gives way, the time never does.
    const room = (this.out.columns || 80) - 1 - 9 - "A start job is running for ".length - when.length;
    let what = this.current;
    if (what.length > room) what = room > 1 ? `${what.slice(0, room - 1)}…` : "";
    this.out.write(`\r\x1b[2K[${stars}] A start job is running for ${what}${this.dim(when)}`);
  }

  private line(tag: string, text: string): void {
    if (this.tty) this.out.write("\r\x1b[2K");
    this.out.write(`[${tag}] ${text}\n`);
    if (this.current === null) this.stop();
  }

  private paint(s: string, code: number): string {
    return this.color ? `\x1b[1;${code}m${s}\x1b[0m` : s;
  }

  private dim(s: string): string {
    return this.color ? `\x1b[2m${s}\x1b[0m` : s;
  }
}

/** "Starting the agent" stays; "Installing slp" becomes "Starting Installing slp". */
function starting(text: string): string {
  return /^Starting /.test(text) ? text : `Starting ${text}`;
}

/** systemd's verbs: "Starting the agent" → "Started the agent", else "Finished <text>". */
function finished(text: string): string {
  return /^Starting /.test(text) ? text.replace(/^Starting /, "Started ") : `Finished ${text}`;
}

/** A setup progress line as a step: "GPU box: pending booting X" → "GPU box: booting X". */
export function stepText(progress: string | null, status: string): string | null {
  if (progress) return progress.replace(/^GPU box: (pending|starting|provisioning) /, "GPU box: ");
  if (status === "pending") return "Waiting for the sandbox";
  if (status === "resuming") return "Waking the sandbox";
  return null;
}
