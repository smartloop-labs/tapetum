/**
 * tapetum's dashboard (t5m), laid out like k9s.
 *
 *   header   context, sandbox / GPU box state and the agent's API (local,
 *            through the proxy, and remote) at the left; the key hints of the
 *            view in the middle; the t5m logo at the right
 *   body     one view in a titled box, the views stacked (Esc goes back one,
 *            the breadcrumbs at the bottom show the stack):
 *              models    the agent's models (↑/↓ j/k select, d/Enter describe,
 *                        l logs, / filter, ctrl-r refresh)
 *              describe  every field of one model (l its logs)
 *              logs      the sandbox's setup, agent, tunnel and gate logs, the
 *                        box's model host log and tapetum command output; of a
 *                        model: the lines naming it (0 toggles all)
 *              plans     the GPU plan for the next up (Enter, 1-9)
 *              help      every key
 *
 * Sandbox state and logs come from api.smartloop.ai (GET /v1/sandbox and
 * /v1/sandbox/telemetry, every 3 s); the models from the agent through the
 * local proxy (GET /v1/models and /v1/models/workspace, every 15 s, only
 * while the sandbox runs). Plain ANSI, no dependencies.
 *
 * `tapetum` (or `t5m`) with no arguments in a terminal opens this. Keys run
 * the tapetum commands, their output going to the logs:
 *   u up · s stop · ctrl-d down (asks y/N) · L login · i sign the agent in
 *   r reconnect docent · p plans · : a command (models, logs, plans, up [plan],
 *   stop, down, connect, login, signin, help, q, q!) · ? help · q quit
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import { api, deviceLogin, getSandbox, healthy, newUrl, openSandbox, share, workspaceName, type DeviceCode } from "./cloud.js";
import { cellWidth, clean, newLines, readable, width } from "./loglines.js";
import { frameDiff } from "./screen.js";
import { splitKeys } from "./keys.js";
import {
  agent, cancelDownload, columnWidths, completion, currentProject, describeModel, downloadModel, fetchModels,
  filterRows, layoutRow, logMatchesModel, MODEL_COLUMNS, modelRow, modelState, needsDownload, parseCommand,
  type Command, type Model, type Project,
} from "./models.js";
import { chosenSkin, defaultSkin, listSkins, loadSkin, nextSkin, saveSkinChoice, type Color, type Role, type Skin } from "./skin.js";

const PORT = Number(process.env.TAPETUM_AGENT_PORT ?? 38540);
const LOG_KEEP = 2000;
const LOG_LINES = 200; // asked of the sandbox each poll
/** The first poll asks for the whole of each log (the API's most), so the
 * dashboard opened mid-setup shows it from the start. */
const FIRST_LOG_LINES = 1000;
let logLines = FIRST_LOG_LINES;

// ---------------------------------------------------------------- state
const logs: string[] = [];
const log = (raw: string) => {
  const line = clean(raw);
  logs.push(line);
  if (logs.length > LOG_KEEP) logs.shift();
  // Scrolled back in a logs view: keep the same lines on screen.
  else for (const v of stack) if (v.kind === "logs" && v.back > 0 && lineInView(line, v)) v.back++;
};

// ---------------------------------------------------------------- views
/**
 * k9s-style views, stacked: Esc goes back one, the breadcrumbs show the
 * stack. `back` is the scroll: lines up from the newest in logs, lines down
 * from the top in describe.
 */
type ViewKind = "models" | "describe" | "logs" | "plans" | "help";
interface View { kind: ViewKind; model?: string; back: number; all?: boolean }
const stack: View[] = [{ kind: "models", back: 0 }];
const cur = () => stack[stack.length - 1];
/** The `/` filter of each filterable view. */
const filters = { models: "", logs: "" };
/** A `:` command or `/` filter being typed. */
let input: { mode: ":" | "/"; text: string } | undefined;
let wrap = true;
/** The newest output line of the running command, shown in the header. */
let cmdLine = "";

let sandbox = { id: "-", status: "checking...", progress: "", url: "", address: "", ready: false, share: "", open: false };
let box = { plan: "-", status: "-", gpu: "" };
let proxy = "checking...";
let signedOut = false;

// ---------------------------------------------------------------- sources
async function sampleProxy(): Promise<void> {
  const t0 = performance.now();
  if (await healthy()) proxy = `up  ${(performance.now() - t0).toFixed(0)} ms`;
  else proxy = sandbox.status === "running" ? "not connected (r reconnects)" : "down";
}

/** The workspace shown: -w's, else the default's name once the API says it. */
let workspace = workspaceName() || "default";

async function sampleSandbox(): Promise<void> {
  try {
    const cur = await getSandbox();
    signedOut = false;
    if (cur?.workspace) workspace = cur.workspace.name;
    if (!cur) { sandbox = { id: "-", status: "none", progress: "", url: "", address: "", ready: false, share: "", open: false }; box = { plan: "-", status: "-", gpu: box.gpu }; return; }
    const next = { id: cur.sandbox.id, status: cur.sandbox.status, progress: cur.sandbox.progress ?? cur.sandbox.error ?? "", url: cur.sandbox.preview_url ?? "", address: cur.sandbox.url ?? "", ready: cur.sandbox.url_ready !== false, share: cur.sandbox.share_url ?? "", open: cur.sandbox.open === true };
    const nextBox = { plan: cur.box?.plan ?? cur.sandbox.plan ?? "-", status: cur.box?.status ?? "-", gpu: box.gpu };
    // Every change of state goes to the logs too, so what happened stays
    // readable after the header has moved on.
    if (next.id !== sandbox.id && next.id !== "-") log(`[sandbox] ${next.id}: ${next.status}`);
    else if (next.status !== sandbox.status && sandbox.status !== "checking...") log(`[sandbox] ${next.status}`);
    if (next.progress && next.progress !== sandbox.progress) log(`[${/^GPU box/.test(next.progress) ? "box" : "sandbox"}] ${next.progress}`);
    if (nextBox.status !== box.status && nextBox.status !== "-") log(`[box] ${nextBox.plan} ${nextBox.status}`);
    sandbox = next;
    box = nextBox;
    if (sandbox.status === "running" && signedInFor !== sandbox.id) void signAgentIn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/sign in|login|401/i.test(msg)) { signedOut = true; sandbox.status = "signed out"; }
    else sandbox.status = "unreachable";
  }
}

/** The sandbox whose agent was signed in (or tried) by this dashboard. */
let signedInFor = "";
let signingIn = false;

/**
 * Sign the sandbox's agent in to smartloop (web search needs it): the API
 * gives it a token of yours, inside the sandbox. Done once per sandbox when
 * it's first seen running, and again with [i].
 */
async function signAgentIn(): Promise<void> {
  if (signingIn) return;
  if (sandbox.status !== "running") { flash = `the sandbox is ${sandbox.status}: sign-in waits for it to run`; return; }
  signingIn = true;
  signedInFor = sandbox.id;
  log("[sandbox] signing your agent in to smartloop (for web search)");
  try {
    await api("POST", "/v1/sandbox/sign-in");
    log("[sandbox] ✔ agent signed in: web search is on");
  } catch (e) {
    log(`[sandbox] ✘ agent sign-in failed: ${e instanceof Error ? e.message : String(e)} ([i] tries again)`);
  } finally {
    signingIn = false;
    render();
  }
}

/** What the sandbox answers on /v1/sandbox/telemetry. */
interface Telemetry {
  sandbox?: { load1: number; cores: number };
  box?: null | {
    load1: number; cores: number; mem_used_mb: number; mem_total_mb: number;
    gpus?: { name: string; util: number; mem_used_mb: number; mem_total_mb: number; power_w: number; power_limit_w?: number; temp_c: number }[];
  };
  logs?: Record<string, string[]>;
}
const LOG_TAGS: Record<string, string> = { setup: "setup", agent: "agent", tunnel: "tunnel", gate: "gate", model_host: "model" };
/** Per source, the lines already shown: each poll's tail adds only what's new. */
const seen: Record<string, string[]> = {};
let telemetryNote = "";
let telemetryBusy = false;


/** No telemetry asked before this time: set by a rate limit (429). */
let telemetryPausedUntil = 0;

async function sampleTelemetry(): Promise<void> {
  if (telemetryBusy || !["running", "pending"].includes(sandbox.status)) return;
  if (Date.now() < telemetryPausedUntil) return;
  telemetryBusy = true;
  try {
    const t = await api<Telemetry>("GET", `/v1/sandbox/telemetry?lines=${logLines}`);
    logLines = LOG_LINES;
    telemetryNote = "";
    const g = t.box?.gpus?.[0];
    if (g) box.gpu = g.name;
    for (const [src, lines] of Object.entries(t.logs ?? {})) {
      const tag = LOG_TAGS[src] ?? src;
      for (const l of newLines(seen[src] ?? [], lines)) if (!HEALTH_CHECK.test(l)) log(`[${tag}] ${readable(l)}`);
      seen[src] = lines;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Rate limited (another dashboard, say): wait out the window, quietly.
    if ((e as { status?: number }).status === 429 || /rate limit/i.test(msg)) {
      telemetryPausedUntil = Date.now() + 10_000;
      return;
    }
    if (msg !== telemetryNote) { telemetryNote = msg; log(`[tapetum] telemetry: ${msg}`); }
  } finally {
    telemetryBusy = false;
  }
}

/** The agent's and gate's own health checks (the proxy's, every second) would bury everything else. */
const HEALTH_CHECK = /GET \/health\b.*\b200\b/;

/** Until the first logs arrive, what the logs are waiting on. */
function preparingLogs(): string | undefined {
  if (Object.keys(seen).length) return undefined;
  if (sandbox.status === "checking...") return "preparing logs… checking your sandbox";
  if (sandbox.status === "pending") return `preparing logs… ${sandbox.progress || "your sandbox is starting"}`;
  if (sandbox.status === "running") return "preparing logs… asking your sandbox";
  return undefined;
}

// ---------------------------------------------------------------- up steps
/** Stages of `t5m up`, each entered when its boot-log output first names it. */
const STAGES: { title: string; marks: RegExp }[] = [
  { title: "sign-in", marks: /sign in|Signed in/i },
  { title: "sandbox", marks: /Requesting your agent sandbox|Waking your agent sandbox|Starting the sandbox|Waiting for the sandbox/ },
  { title: "slp", marks: /Installing slp/ },
  { title: "GPU box", marks: /GPU box:|Requesting the GPU box/ },
  { title: "model host", marks: /model host/ },
  { title: "agent", marks: /Starting the agent|Reached target: agent sandbox/ },
  { title: "proxy", marks: /local proxy/ },
  { title: "docent → cloud", marks: /Pointed docent|tapetum is up/ },
];
type Splash = { stage: number; started: number[]; detail: string;
  result?: "ok" | "fail"; error?: string; endedAt?: number };
let splash: Splash | undefined;
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function splashLine(raw: string): void {
  if (!splash) return;
  const l = raw.trim();
  for (let i = splash.stage + 1; i < STAGES.length; i++) {
    if (STAGES[i].marks.test(l)) { for (let j = splash.stage + 1; j <= i; j++) splash.started[j] = Date.now(); splash.stage = i; break; }
  }
  const text = l.replace(/^\[[ A-Z*]{6}\]\s*/, "");
  if (/^\[\s+OK\s+\]/.test(l) || /^\[[ *]{6}\]/.test(l) || /^Starting /.test(l)) splash.detail = text;
  if (/^\[FAILED\]/.test(l) || /^tapetum: /.test(l)) splash.error = text.replace(/^tapetum: /, "");
  else if (splash.error && /^\s{9}\S/.test(raw)) splash.error += ` · ${l}`;
}

// ---------------------------------------------------------------- commands
// TAPETUM_HOME (Homebrew: opt/tapetum/libexec) survives `brew upgrade`; this
// file's own folder (Cellar/tapetum/<version>) is deleted by it, which broke
// the keys of a dashboard left open across an upgrade.
const HOME_DIR = process.env.TAPETUM_HOME && existsSync(process.env.TAPETUM_HOME) ? process.env.TAPETUM_HOME : join(import.meta.dirname, "..");
const TAPETUM = process.env.TAPETUM_BIN || join(HOME_DIR, "bin", "tapetum"); // override: tests
/** This tool's version, from the package.json it ships with. */
const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version as string; } catch { return "?"; }
})();
/**
 * A GPU plan; from the API's plan list when it answers, else this list. On
 * demand only: a sandbox's box is never Spot (the API maps a Spot name, like
 * a100, to the same GPU on demand).
 */
type Plan = { name: string; gpu: string; price: string; stopped: string; status: string };
let plans: Plan[] = [
  { name: "a100-ondemand", gpu: "A100 40 GB", price: "", stopped: "", status: "" },
  { name: "l4-ondemand", gpu: "L4 24 GB", price: "", stopped: "", status: "" },
  { name: "t4-ondemand", gpu: "Tesla T4 16 GB", price: "", stopped: "", status: "" },
];
let plan = process.env.TAPETUM_PLAN || "a100-ondemand";
/** The highlighted row of the Plans view. */
let planSel = 0;
/** Plans that can't be created yet ("coming soon") can't be picked. */
const selectable = (p: Plan) => !/coming soon/i.test(p.status);

async function loadPlans(): Promise<void> {
  try {
    const r = await api<{ plans?: { id: string; label?: string; spot?: boolean; hourly_usd?: number; stopped_hourly_usd?: number; status?: string }[] }>("GET", "/v1/sandbox/plans");
    const money = (v: unknown) => (typeof v === "number" ? `$${v.toFixed(2)}` : "");
    const rows = (r.plans ?? []).filter((p) => !p.spot && !/TPU/i.test(p.label ?? "")).map((p) => ({
      name: p.id,
      gpu: (p.label ?? "").replace(/^1x NVIDIA /, "").split(",")[0],
      price: money(p.hourly_usd),
      stopped: money(p.stopped_hourly_usd),
      status: p.status === "available" ? "" : p.status === "elsewhere" ? "other regions" : (p.status ?? ""),
    }));
    if (rows.length) { plans = rows; render(); }
  } catch {
    // keep the built-in list
  }
}
let running: { name: string; child: ChildProcess } | undefined;
/** A sign-in in progress (L): its code, once the API gives one. */
type Login = { code?: DeviceCode; abort: AbortController };
let login: Login | undefined;

/** Sign in with a code, inside the dashboard: a panel shows the link and code. */
async function startLogin(): Promise<void> {
  if (login) return;
  const abort = new AbortController();
  const me: Login = { abort };
  login = me;
  log("[tapetum] ▶ signing in with your smartloop account");
  render();
  try {
    const email = await deviceLogin((code) => {
      me.code = code;
      log(`[tapetum] open ${code.url} and confirm the code ${code.user_code}`);
      render();
    }, abort.signal);
    if (login !== me) return; // cancelled meanwhile
    log(`[tapetum] ✔ signed in${email ? ` as ${email}` : ""}`);
    flash = "signed in";
    signedOut = false;
    sandbox.status = "checking...";
  } catch (e) {
    if (abort.signal.aborted || login !== me) return;
    log(`[tapetum] ✘ sign-in failed: ${e instanceof Error ? e.message : String(e)} (L tries again)`);
  } finally {
    if (login === me) login = undefined;
  }
  await sampleSandbox();
  render();
}

function cancelLogin(): void {
  if (!login) return;
  login.abort.abort();
  login = undefined;
  log("[tapetum] sign-in cancelled");
  flash = "sign-in cancelled";
}
let confirming = false;
let flash = "";

/** Run a tapetum command, its output to the logs; false when another is running. */
function runCommand(name: string, args: string[] = []): boolean {
  if (running) { flash = `'${running.name}' is still running`; return false; }
  if (name === "up") args = [plan];
  log(`[tapetum] ▶ tapetum ${[name, ...args].join(" ")}`);
  const child = spawn("bash", [TAPETUM, name, ...args], {
    cwd: HOME_DIR, // our own cwd may be an upgraded-away version folder
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });
  running = { name, child };
  cmdLine = "";
  if (name === "up") splash = { stage: -1, started: [], detail: `plan ${plan}` };
  let buf = "";
  const onData = (d: Buffer) => {
    buf += d.toString().replace(/\r/g, "\n");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
      buf = buf.slice(i + 1);
      if (l.trim()) { log(`[${name}] ${l}`); cmdLine = l.trim(); if (name === "up") splashLine(l); }
    }
  };
  child.stdout!.on("data", onData);
  child.stderr!.on("data", onData);
  child.on("close", (code) => {
    log(`[tapetum] ${code === 0 ? "✔" : "✘"} ${name} ${code === 0 ? "done" : `failed (exit ${code})`}`);
    running = undefined;
    if (name === "up" && splash) {
      splash.result = code === 0 ? "ok" : "fail";
      splash.endedAt = Date.now();
      // Done: the steps fold away after a moment; a failure stays until Esc or the next up.
      if (code === 0) { splash.stage = STAGES.length; setTimeout(() => { if (splash?.result === "ok") { splash = undefined; render(); } }, 8_000); }
    }
    void sampleSandbox();
  });
  return true;
}

// ---------------------------------------------------------------- render
const c = (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s: string) => c(2, s), bold = (s: string) => c(1, s);

// ---------------------------------------------------------------- skin
/** The skins tapetum ships; the user's own are in ~/.config/tapetum/skins. */
const SKINS_DIR = join(HOME_DIR, "skins");
let S: Skin = defaultSkin();
let skinFile: string | undefined;

/** Switch to the skin `name` (saved for the next start with `save`); its file is watched for edits. */
function applySkin(name: string | undefined, save = false): void {
  try {
    const r = loadSkin(name, SKINS_DIR);
    S = r.skin;
    if (skinFile !== r.file) {
      if (skinFile) unwatchFile(skinFile);
      skinFile = r.file;
      if (r.file) { const f = r.file; watchFile(f, { interval: 1000 }, () => { applySkin(f); render(); }); }
    }
    if (r.unknown.length) log(`[tapetum] skin ${S.name}: no color reads ${r.unknown.join(", ")}`);
    if (save) saveSkinChoice(name ?? "default");
    flash = `skin: ${S.name}`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`[tapetum] ✘ skin: ${msg}`);
    flash = `skin: ${msg}`;
  }
}

/** Text in a skin color; the terminal's own for `default`. */
const fg = (col: Color, x: string) => (col ? `\x1b[38;2;${col.join(";")}m${x}\x1b[0m` : x);
/** Visible width of a string with ANSI colors. */
const vis = width;

/** Log lines tinted by their source tag. */
// No dark grey (90): it barely shows on a dark terminal.
const LOG_COLORS: Record<string, Role> = {
  agent: "logAgent", model: "logModel", tunnel: "logTunnel", gate: "logGate", setup: "logSetup",
  tapetum: "logTapetum", sandbox: "logSandbox", box: "logBox", models: "logModels",
};
function logColor(l: string): Color {
  if (/error|failed|✘|denied|refused/i.test(l)) return S.logError;
  const tag = l.match(/^\[(\w+)\]/)?.[1] ?? "";
  return S[LOG_COLORS[tag] ?? "logCommand"]; // tapetum command output
}

/** A log line as screen rows `w` wide: long lines wrap, continuations indented. */
function wrapLog(l: string, w: number): string[] {
  const color = logColor(l);
  const rows: string[] = [];
  let rest = l, width = w;
  while (rest.length > width) {
    // Break at the last space that keeps at least half the row; else mid-word.
    let cut = rest.lastIndexOf(" ", width);
    if (cut < width / 2) cut = width;
    rows.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
    width = Math.max(1, w - 2);
  }
  rows.push(rest);
  return rows.map((r, i) => " " + fg(color, (i ? "  " : "") + r));
}


/**
 * The steps of a running (or just finished) up, above the logs on the same
 * screen: a row of stage chips (wrapped to the width), then the current
 * detail or the outcome.
 */
function renderSteps(out: string[], W: number): void {
  const sp = splash!;
  const spin = SPIN[Math.floor(Date.now() / 100) % SPIN.length];
  const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
  const chips = STAGES.map((st, i) => {
    const t0 = sp.started[i], t1 = sp.started[i + 1] ?? sp.endedAt ?? Date.now();
    if (i < sp.stage || sp.result === "ok") return { text: `✔ ${st.title}${t0 ? ` ${secs(t1 - t0)}` : ""}`, paint: (x: string) => fg(S.ok, x) };
    if (i === sp.stage) {
      const icon = sp.result === "fail" ? "✘" : spin;
      return { text: `${icon} ${st.title}${t0 ? ` ${secs((sp.endedAt ?? Date.now()) - t0)}` : ""}`, paint: (x: string) => c(sp.result === "fail" ? 31 : 33, bold(x)) };
    }
    return { text: `· ${st.title}`, paint: dim };
  });
  let line = " " + fg(S.accent, bold("up")) + dim(` ${plan} `), len = 4 + plan.length;
  for (const ch of chips) {
    if (len + ch.text.length + 3 > W) { out.push(line); line = "      "; len = 6; }
    line += (len > 6 ? dim(" › ") : "") + ch.paint(ch.text); len += ch.text.length + 3;
  }
  out.push(line);
  if (sp.result === "ok") {
    out.push(" " + band(S.ok, S.cursorFg, " ready ") + "  run " + bold("docent") + ": it runs on your cloud agent " + dim("(in a terminal opened earlier, run hash -r first)"));
  } else if (sp.result === "fail") {
    out.push(" " + band(S.dangerBg, S.dangerFg, " up failed ") + "  " + (sp.error ?? "see the logs below").slice(0, W - 16) + dim("   u: try again · Esc: hide"));
  } else if (sp.detail) {
    out.push("      " + dim(sp.detail.slice(0, W - 8)));
  }
  out.push(dim("─".repeat(W)));
}

function renderLogin(out: string[], W: number): void {
  const code = login!.code;
  const spin = SPIN[Math.floor(Date.now() / 100) % SPIN.length];
  out.push("");
  out.push("  " + bold("Sign in with your smartloop account"));
  out.push("");
  if (!code) {
    out.push("  " + fg(S.warn, spin) + " " + dim("asking api.smartloop.ai for a code…"));
    return;
  }
  out.push("  1. Open " + fg(S.accent, code.url.slice(0, Math.max(10, W - 12))));
  out.push(dim("     (a browser should have opened it; any device works)"));
  out.push("");
  out.push("  2. Confirm the code");
  out.push("");
  out.push("       " + c(7, bold(`  ${code.user_code}  `)));
  out.push("");
  const left = Math.max(0, Math.round((code.expires_at - Date.now()) / 1000));
  out.push("  " + fg(S.warn, spin) + " " + dim(`waiting for the confirmation · expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`));
}

// ---------------------------------------------------------------- models
let models: Model[] = [];
let modelsLoaded = false;
let modelsNote = "";
let modelsAt = 0;
let modelsBusy = false;
/** The highlighted row of the Models view, and its model (kept across refreshes and filters). */
let modelSel = 0;
let selName = "";
/** The agent, through the local proxy (which adds its token). */
const AGENT = `http://127.0.0.1:${PORT}`;
/** The agent's current project (docent's): where `use` switches the model. */
let project: Project | undefined;
/** Downloads under way, by model: their progress, for the table. */
const downloads = new Map<string, { status: string; percent?: number }>();
/** The model being switched to, while it is. */
let using = "";
const enc = encodeURIComponent;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Download `m` onto the GPU box, its progress in the table and every 10% in
 * the logs; with a project, it's enabled there too. Cloud models are only
 * registered (`cloud`). False when it failed or was cancelled.
 */
async function download(m: Model, projectId?: string, cloud = false): Promise<boolean> {
  if (downloads.has(m.name)) { flash = `${m.name} is already downloading`; return false; }
  const d: { status: string; percent?: number } = { status: "starting" };
  downloads.set(m.name, d);
  if (!cloud) log(`[models] ▶ downloading ${m.name} onto the GPU box`);
  let logged = -1;
  try {
    await downloadModel(AGENT, m.name, projectId, (e) => {
      const st = String(e.data.status ?? e.event);
      if (typeof e.data.percent === "number") d.percent = e.data.percent;
      const step = d.percent == null ? -1 : Math.floor(d.percent / 10);
      if (st !== d.status || step > logged) {
        if (st !== "completed" && (st !== "downloading" || step > logged)) log(`[models] ${m.name}: ${String(e.data.message ?? st)}`);
        logged = Math.max(logged, step);
      }
      d.status = st;
      render();
    }, undefined, cloud);
    if (!cloud) log(`[models] ✔ ${m.name} downloaded`);
    return true;
  } catch (e) {
    log(`[models] ✘ ${m.name}: ${errText(e) === "cancelled" ? "download cancelled" : `download failed: ${errText(e)}`}`);
    return false;
  } finally {
    downloads.delete(m.name);
    void sampleModels(true);
  }
}

/**
 * Make `m` the model of the agent's current project (docent's), as docent's
 * own picker does: download it if it isn't here yet, enable it and make it
 * the active one, then load it onto the GPU.
 */
async function useModel(m: Model): Promise<void> {
  if (using) { flash = `still switching to ${using}`; return; }
  if (m.is_accessible === false) { flash = `${m.name} isn't on your plan`; return; }
  using = m.name;
  render();
  try {
    const p = await currentProject(AGENT);
    if (!p) { log("[models] ✘ the agent has no project yet: run docent once (it makes one), then pick the model"); return; }
    log(`[models] ▶ switching ${p.name || p.id} to ${m.name}`);
    if (!m.downloaded && !(await download(m, p.id, m.type === "remote"))) return;
    await agent(AGENT, "PATCH", `/v1/projects/${enc(p.id)}/models/${enc(m.name)}`, { enabled: true, is_active: true });
    if (m.type !== "remote") log(`[models] loading ${m.name} onto the GPU`);
    await agent(AGENT, "POST", "/v1/models/load", { project_id: p.id });
    log(`[models] ✔ ${m.name} is the model now`);
    flash = `using ${m.name}`;
  } catch (e) {
    log(`[models] ✘ couldn't switch to ${m.name}: ${errText(e)}`);
  } finally {
    using = "";
    void sampleModels(true);
    render();
  }
}

function startDownload(m: Model | undefined): void {
  if (!m) { flash = "no model selected"; return; }
  if (!needsDownload(m)) { flash = m.downloaded ? `${m.name} is already downloaded` : `${m.name} runs in the cloud: nothing to download`; return; }
  if (m.is_accessible === false) { flash = `${m.name} isn't on your plan`; return; }
  if (!proxy.startsWith("up")) { flash = "the agent isn't connected yet: wait for the sandbox (r reconnects)"; return; }
  void (async () => {
    // For the agent's current project, as docent's picker does: without one
    // the agent registers the model for every project and reloads its main
    // model. `a` then switches to it.
    const p = await currentProject(AGENT).catch(() => undefined);
    if (await download(m, p?.id)) flash = `${m.name} downloaded: a uses it`;
    render();
  })();
}

async function stopDownload(m: Model | undefined): Promise<void> {
  if (!m || !downloads.has(m.name)) { flash = "no download of this model to cancel"; return; }
  flash = (await cancelDownload(AGENT, m.name).catch(() => false)) ? `cancelling ${m.name}` : "nothing to cancel";
  render();
}

/** A model by name, or the selected one. */
function modelNamed(name?: string): Model | undefined {
  if (!name) return selectedModel();
  const m = models.find((x) => x.name === name);
  if (!m) flash = `no model '${name}'`;
  return m;
}

const shownModels = () => filterRows(models, modelRow, filters.models);
const selectedModel = (): Model | undefined => shownModels()[modelSel];

/**
 * The agent's models, through the local proxy, every 15 s (or now, with
 * force). Only while the sandbox runs: asking a paused one would wake it.
 */
async function sampleModels(force = false): Promise<void> {
  if (modelsBusy || sandbox.status !== "running" || !proxy.startsWith("up")) return;
  if (!force && Date.now() - modelsAt < 15_000) return;
  modelsBusy = true;
  modelsAt = Date.now();
  try {
    ({ models, project } = await fetchModels(AGENT, AbortSignal.timeout(20_000)));
    modelsLoaded = true;
    modelsNote = "";
    const i = shownModels().findIndex((m) => m.name === selName);
    modelSel = i >= 0 ? i : Math.min(modelSel, Math.max(0, shownModels().length - 1));
  } catch (e) {
    modelsNote = e instanceof Error ? e.message : String(e);
  } finally {
    modelsBusy = false;
    render();
  }
}

function selectModel(i: number): void {
  const list = shownModels();
  modelSel = Math.max(0, Math.min(list.length - 1, i));
  selName = list[modelSel]?.name ?? selName;
}

/** Whether a log line shows in a logs view: its model (unless all), then its filter. */
function lineInView(l: string, v: View): boolean {
  if (v.model && !v.all && !logMatchesModel(l, models.find((m) => m.name === v.model) ?? { name: v.model, model_id: "" })) return false;
  return !filters.logs || filterRows([l], (x) => [x], filters.logs).length > 0;
}

// ---------------------------------------------------------------- keys
function open(kind: ViewKind, model?: string): void {
  const v = cur();
  if (v.kind === kind && v.model === model) return;
  // The same kind again replaces it rather than stacking up.
  if (v.kind === kind) stack.pop();
  if (kind === "plans") {
    planSel = Math.max(0, plans.findIndex((p) => p.name === plan));
    void loadPlans(); // fresh prices and availability
  }
  stack.push({ kind, model, back: 0 });
}

function goBack(): void {
  if (stack.length > 1) stack.pop();
  else if (filters.models) { filters.models = ""; selectModel(shownModels().findIndex((m) => m.name === selName)); }
}

/** Up, with its steps above the logs. */
function startUp(): void {
  if (!runCommand("up")) return;
  stack.length = 1;
  open("logs");
}

function askDown(): void {
  if (running) { flash = `'${running.name}' is still running`; return; }
  confirming = true;
}

/** Let the sandbox's direct URL answer without the agent token, or need it again. */
async function setOpen(open: boolean): Promise<void> {
  flash = open ? "opening the direct URL…" : "closing the direct URL…";
  render();
  try {
    const r = await openSandbox(open);
    sandbox.open = r.open;
    if (!open) log("[tapetum] ✔ direct URL closed: it needs the agent token again");
    else log(`[tapetum] ✔ direct URL ${r.applied ? "open" : "opens at the next start"}: no agent token needed (anyone with the address can use your agent; :close closes it)`);
    flash = open ? "direct URL open" : "direct URL closed";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`[tapetum] ✘ ${open ? "open" : "close"}: ${msg}`);
    flash = `${open ? "open" : "close"}: ${msg}`;
  }
  render();
}

/** Make (or replace), or turn off, the share link; it shows in the header. */
async function shareLink(off: boolean): Promise<void> {
  try {
    const url = await share(off);
    sandbox.share = url ?? "";
    if (url) log(`[tapetum] ✔ share link: ${url} (anyone with it can use your agent, billed to you; :share again replaces it, :unshare turns it off)`);
    else log("[tapetum] share link turned off");
    flash = url ? "share link made: in the header" : "share link off";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`[tapetum] ✘ share: ${msg}`);
    flash = `share: ${msg}`;
  }
  render();
}

/** A new address for the sandbox; the old one stops answering. */
async function newAddress(): Promise<void> {
  try {
    const url = await newUrl();
    if (url) sandbox.address = url;
    log(url ? `[tapetum] ✔ new address: ${url} (the old one no longer answers)` : "[tapetum] new address saved: the sandbox answers at it once it has started");
    flash = url ? "new address: in the header" : "new address saved";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`[tapetum] ✘ newurl: ${msg}`);
    flash = `newurl: ${msg}`;
  }
  render();
}

function quit(force: boolean): void {
  if (running && !force) { flash = `'${running.name}' is running: Q (or :q!) stops it and quits`; return; }
  running?.child.kill();
  process.exit(0);
}

function exec(cmd: Command | undefined): void {
  if (!cmd) return;
  switch (cmd.kind) {
    case "view":
      if (cmd.view === "models") stack.length = 1;
      else if (cmd.view === "logs") { stack.length = 1; open("logs"); }
      else open(cmd.view);
      break;
    case "run":
      if (cmd.name === "down") askDown();
      else if (cmd.name === "up") {
        const p = cmd.args[0];
        if (p && !/^[a-z0-9][a-z0-9-]*$/.test(p)) { flash = `not a plan: ${p}`; return; }
        if (p) plan = p;
        startUp();
      } else runCommand(cmd.name);
      break;
    case "login":
      if (running) { flash = `'${running.name}' is still running`; return; }
      void startLogin();
      break;
    case "signin": void signAgentIn(); break;
    case "share":
      void shareLink(cmd.off);
      break;
    case "newurl":
      void newAddress();
      break;
    case "open":
      void setOpen(cmd.open);
      break;
    case "skin":
      if (cmd.name) applySkin(cmd.name, true);
      else flash = `skins: ${listSkins(SKINS_DIR).join(", ")} · now ${S.name} · :skin <name>`;
      break;
    case "model": {
      const m = modelNamed(cmd.name);
      if (!m) break;
      if (cmd.action === "use") void useModel(m);
      else startDownload(m);
      break;
    }
    case "quit": quit(cmd.force); break;
    case "unknown": flash = `unknown command '${cmd.text}' (? lists them)`; break;
  }
}

function onKey(k: string): void {
  if (input) { onInputKey(k); render(); return; }
  flash = "";
  if (confirming) {
    confirming = false;
    if (k === "y" || k === "Y") runCommand("down", ["-y"]);
    else flash = "down cancelled";
    render();
    return;
  }
  if (login) {
    if (k === "\x1b" || k === "q" || k === "L") cancelLogin();
    else if (k === "\x03") process.exit(0);
    render();
    return;
  }
  if (k === "\x1b" && splash?.result) { splash = undefined; render(); return; }
  if (!onViewKey(k)) {
    switch (k) {
      case ":": input = { mode: ":", text: "" }; break;
      case "/":
        if (cur().kind === "models" || cur().kind === "logs") input = { mode: "/", text: "" };
        else flash = "nothing to filter here";
        break;
      case "?": open("help"); break;
      case "\x1b": goBack(); break;
      case "q": case "\x03": quit(false); break;
      case "Q": quit(true); break;
      case "u": startUp(); break;
      case "s": runCommand("stop"); break;
      case "\x04": askDown(); break; // ctrl-d, as k9s deletes
      case "L": exec({ kind: "login" }); break;
      case "t": applySkin(nextSkin(S.name, listSkins(SKINS_DIR)), true); break;
      case "i": void signAgentIn(); break;
      case "r": runCommand("connect"); break;
      case "\x0c": redrawAll(); break; // ctrl-l: draw the whole window again
      case "\x12": modelsNote = ""; void sampleModels(true); flash = "refreshing models"; break; // ctrl-r
      case "p":
        if (running) { flash = "plan applies to the next up; wait for the current command"; break; }
        open("plans");
        break;
    }
  }
  render();
}

/** A `:` command or `/` filter being typed; a `/` filter applies as it's typed. */
function onInputKey(k: string): void {
  const inp = input!;
  const key = cur().kind === "logs" ? "logs" : "models";
  const apply = () => {
    if (inp.mode !== "/") return;
    filters[key] = inp.text;
    if (key === "models") selectModel(0);
    else cur().back = 0;
  };
  if (k === "\x1b") { if (inp.mode === "/") { inp.text = ""; apply(); } input = undefined; return; }
  if (k === "\x03") process.exit(0);
  if (k === "\r" || k === "\n") {
    input = undefined;
    if (inp.mode === ":") exec(parseCommand(inp.text));
    return;
  }
  if (k === "\t") { if (inp.mode === ":") inp.text += completion(inp.text); return; }
  if (k === "\x7f" || k === "\b") { inp.text = inp.text.slice(0, -1); apply(); return; }
  if (k.startsWith("\x1b")) return; // arrows and the like
  inp.text += k.replace(/[\x00-\x1f]/g, "");
  apply();
}

/** The current view's own keys; false hands the key on to the global ones. */
function onViewKey(k: string): boolean {
  const v = cur();
  const page = Math.max(1, (process.stdout.rows || 30) - 12);
  const up = k === "\x1b[A" || k === "k", down = k === "\x1b[B" || k === "j";
  const pgUp = k === "\x1b[5~" || k === "b" || k === "\x02", pgDn = k === "\x1b[6~" || k === " " || k === "\x06";
  switch (v.kind) {
    case "models": {
      const m = selectedModel();
      if (up) selectModel(modelSel - 1);
      else if (down) selectModel(modelSel + 1);
      else if (pgUp) selectModel(modelSel - page);
      else if (pgDn) selectModel(modelSel + page);
      else if (k === "g") selectModel(0);
      else if (k === "G") selectModel(Infinity);
      else if (k === "d" || k === "\r" || k === "\n") { if (m) open("describe", m.name); else flash = "no model selected"; }
      else if (k === "l") open("logs", m?.name);
      else if (k === "a") { if (m) void useModel(m); else flash = "no model selected"; }
      else if (k === "D") startDownload(m);
      else if (k === "x") void stopDownload(m);
      else return false;
      return true;
    }
    case "describe": {
      if (up) v.back = Math.max(0, v.back - 1);
      else if (down) v.back++;
      else if (pgUp) v.back = Math.max(0, v.back - page);
      else if (pgDn) v.back += page;
      else if (k === "g") v.back = 0;
      else if (k === "l") open("logs", v.model);
      else return false;
      return true;
    }
    case "logs": {
      const maxBack = Math.max(0, logs.filter((l) => lineInView(l, v)).length - 1);
      if (up) v.back = Math.min(maxBack, v.back + 1);
      else if (down) v.back = Math.max(0, v.back - 1);
      else if (pgUp) v.back = Math.min(maxBack, v.back + page);
      else if (pgDn) v.back = Math.max(0, v.back - page);
      else if (k === "g") v.back = maxBack;
      else if (k === "G") v.back = 0;
      else if (k === "w") { wrap = !wrap; flash = `wrap ${wrap ? "on" : "off"}`; }
      else if (k === "0" && v.model) { v.all = !v.all; v.back = 0; flash = v.all ? "all logs" : `logs of ${v.model}`; }
      else return false;
      return true;
    }
    case "plans": {
      const move = (d: number) => {
        // Skip rows that can't be picked; stay put if there are none that way.
        for (let i = planSel + d; i >= 0 && i < plans.length; i += d) if (selectable(plans[i])) { planSel = i; return; }
      };
      const pick = (i: number) => {
        const p = plans[i];
        if (!p || !selectable(p)) return;
        plan = p.name;
        flash = `plan for the next up: ${plan}`;
        goBack();
      };
      if (up) move(-1);
      else if (down) move(1);
      else if (k === "\r" || k === "\n" || k === " ") pick(planSel);
      else if (/^[1-9]$/.test(k)) pick(Number(k) - 1);
      else if (k === "q" || k === "p") goBack();
      else return false;
      return true;
    }
    case "help":
      if (up) v.back = Math.max(0, v.back - 1);
      else if (down) v.back++;
      else if (k === "q") goBack();
      else return false;
      return true;
  }
}

// ---------------------------------------------------------------- k9s look
// k9s's default skin.
/** Text on a background; without a background color, reversed. */
const band = (bg: Color, f: Color, s: string) =>
  `\x1b[${bg ? `48;2;${bg.join(";")}` : "7"}${f ? `;38;2;${f.join(";")}` : ""}m${s}\x1b[0m`;
const TONE: Record<string, Role> = { ok: "rowOk", info: "rowInfo", dim: "rowDim", bad: "rowBad" };

/** `s` cut or padded to `w` visible characters, its colors kept. */
function fit(s: string, w: number): string {
  let out = "", n = 0, full = false;
  const re = /\x1b\[[0-9;?]*[a-zA-Z]/y;
  for (let i = 0; i < s.length;) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (m) { out += m[0]; i += m[0].length; continue; }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    i += ch.length;
    const cw = cellWidth(ch.codePointAt(0)!);
    if (!full && n + cw <= w) { out += ch; n += cw; }
    else full = true; // a wide character that doesn't fit: nothing after it either
  }
  return out + " ".repeat(Math.max(0, w - n));
}

/** A k9s box title: Name(scope)[count] </filter>. */
function title(name: string, scope?: string, count?: number, filter?: string): string {
  return fg(S.title, bold(name)) + (scope ? fg(S.scope, `(${scope})`) : "") +
    (count != null ? fg(S.counter, `[${count}]`) : "") + (filter ? " " + fg(S.filter, `</${filter}>`) : "");
}

/**
 * A box `h` rows high, `W` wide, its title centered in the top border. A
 * full-width box (`pin`) moves the cursor to the last column for its right
 * border, so a character the terminal draws wider than counted can't push
 * the border off.
 */
function frame(head: string, inner: string[], W: number, h: number, color: Color = S.border, pin = false): string[] {
  const edge = pin ? `\x1b[${W}G` : "";
  const tw = vis(head) + 2;
  const left = Math.max(1, Math.floor((W - 2 - tw) / 2)), right = Math.max(0, W - 2 - tw - left);
  const out = [fg(color, "┌" + "─".repeat(left)) + " " + head + " " + fg(color, "─".repeat(right) + "┐")];
  for (let i = 0; i < h - 2; i++) out.push(fg(color, "│") + fit(inner[i] ?? "", W - 2) + edge + fg(color, "│"));
  out.push(fg(color, "└" + "─".repeat(Math.max(0, W - 2)) + "┘"));
  return out;
}

/** Key hints of the current view, then the global ones. */
function menu(): [string, string][] {
  const v = cur();
  const own: Record<ViewKind, [string, string][]> = {
    models: [["a", "Use"], ["D", "Download"], ["x", "Cancel download"], ["d", "Describe"], ["l", "Logs"], ["/", "Filter"], ["ctrl-r", "Refresh"]],
    describe: [["l", "Logs"], ["j/k", "Scroll"], ["esc", "Back"]],
    logs: [...(v.model ? [["0", v.all ? "This model" : "All logs"] as [string, string]] : []), ["w", `Wrap ${wrap ? "off" : "on"}`], ["/", "Filter"], ["g/G", "Top/Follow"], ["esc", "Back"]],
    plans: [["enter", "Pick"], ["1-9", "Quick pick"], ["esc", "Back"]],
    help: [["j/k", "Scroll"], ["esc", "Back"]],
  };
  return [...own[v.kind], ["u", "Up"], ["s", "Stop"], ["ctrl-d", "Down"], ["p", "Plans"], ["L", "Login"],
    ["i", "Agent sign-in"], ["r", "Reconnect"], ["t", "Theme"], [":", "Command"], ["?", "Help"], ["q", "Quit"]];
}

const API_HOST = (() => { try { return new URL(process.env.TAPETUM_API ?? "https://api.smartloop.ai").host; } catch { return "?"; } })();

/**
 * t5m (tapetum: t, five letters, m; as kubernetes is k8s), in the 90s BBS
 * "ANSI Shadow" letters: the blocks in a gradient across the logo, the
 * shadow strokes in their own color (skin: logoColor → logoMidColor →
 * logoEndColor, logoShadowColor).
 */
const LOGO_BIG = [
  // The ANSI Shadow 5 is drawn as its S: this one has a shorter middle bar
  // and a rounded bowl, so it reads as a 5.
  "████████╗ ███████╗ ███╗   ███╗",
  "╚══██╔══╝ ██╔════╝ ████╗ ████║",
  "   ██║    ██████╗  ██╔████╔██║",
  "   ██║    ╚════██╗ ██║╚██╔╝██║",
  "   ██║    ██████╔╝ ██║ ╚═╝ ██║",
  "   ╚═╝    ╚═════╝  ╚═╝     ╚═╝",
]
const logoWidth = (l: string[]) => Math.max(...l.map((r) => [...r].length));

/** A logo row painted: blocks by the gradient, the rest in the shadow color. */
function paintLogo(row: string, width: number): string {
  const mix = (a: Color, b: Color, t: number): Color =>
    a && b ? (a.map((v, k) => Math.round(v + (b[k] - v) * t)) as [number, number, number]) : a ?? b;
  // Three stops when the skin has a middle one, else two.
  const at = (t: number): Color =>
    S.logoMid ? (t < 0.5 ? mix(S.logo, S.logoMid, t * 2) : mix(S.logoMid, S.logoEnd, t * 2 - 1)) : mix(S.logo, S.logoEnd, t);
  return [...row.padEnd(width)].map((ch, x) =>
    ch === " " ? ch : /[█▀▄▌▐]/.test(ch) ? fg(at(x / Math.max(1, width - 1)), ch) : fg(S.logoShadow, ch)).join("");
}

/** The header: info at the left, key hints in the middle, GPU graphs at the right. */
/** The header's left width so far, the width it was for, and whether all hints fit. */
let leftHigh = 0, leftFor = 0, hintsShown = true;

function header(W: number): string[] {
  const sbColor = sandbox.status === "running" ? S.ok : ["none", "failed", "signed out", "unreachable"].includes(sandbox.status) ? S.bad : S.warn;
  const boxColor = box.status === "running" ? S.ok : box.status === "-" ? S.off : S.warn;
  const L = (label: string, value: string) => fg(S.label, `${label}:`.padEnd(9)) + " " + value;
  const progress = sandbox.status !== "running" && sandbox.progress ? dim(`  ${sandbox.progress}`) : "";
  const left = [
    L("Context", fg(S.value, bold("smartloop")) + dim(` ${API_HOST}`) + "  " + fg(S.label, "workspace ") + fg(S.value, workspace)),
    L("Sandbox", fg(sbColor, sandbox.status) + " " + dim(sandbox.id) + progress),
    L("Box", fg(boxColor, box.status) + " " + fg(S.value, box.plan) + (box.gpu ? dim(`  ${box.gpu}`) : "")),
    // The agent's API: on this machine through the proxy (it adds the
    // token), and in the cloud, where a call needs the agent token.
    L("API", fg(S.value, `http://localhost:${PORT}`) + "  " + (proxy.startsWith("up") ? fg(S.ok, proxy) : fg(sandbox.status === "running" ? S.bad : S.off, proxy))),
    // The account's own address (<hash>.smartloop.ai, no token, from any
    // machine). Never the provider's preview URL: that is the proxy's
    // business, not something to hand out.
    // Until that answers, the public share link (made by every up, like
    // ngrok's): https, for tools that won't call http or localhost.
    L("URL", sandbox.address && sandbox.ready ? fg(S.value, sandbox.address)
      : sandbox.share ? fg(S.value, sandbox.share)
      : sandbox.address ? fg(S.value, sandbox.address) + dim("  answers once the sandbox is up")
      : dim("-")),
    L("Plan", fg(S.value, plan) + dim("  for the next up")),
    running ? L("Running", fg(S.warn, `● ${running.name}`) + dim(cmdLine ? `  ${cmdLine}` : "")) : L("t5m Rev", fg(S.value, `v${VERSION}`)),
  ];
  // The logo at the far right, as k9s has its own; it goes only on a very
  // narrow terminal.
  // Always the one logo: on a narrow window the hints give way first; it
  // goes only when it can't fit beside the info at all.
  // Sized by what the info shows, but only ever growing (until a resize), so
  // the header doesn't jump as values change. The info first, the URL whole
  // (a cut link is a dead link someone copies), then the logo, which gives
  // way when both don't fit; the hints get what's left, and the bottom line
  // shows them when they don't fit here.
  if (W !== leftFor) { leftFor = W; leftHigh = 0; }
  leftHigh = Math.max(leftHigh, ...left.map((l) => vis(l) + 2));
  const bigW = logoWidth(LOGO_BIG) + 1;
  const logo = W >= 62 && leftHigh <= W - bigW ? LOGO_BIG : [];
  const LOGO_W = logo.length ? logoWidth(logo) : 0;
  const logoW = logo.length ? LOGO_W + 1 : 0;
  const LW = Math.max(30, Math.min(leftHigh, W - logoW));
  const rightW = logoW;
  const MW = Math.max(0, W - LW - rightW);
  // The hints in columns of six, as many columns as fit.
  const items = menu().map(([k, label]) => [fg(/^\d/.test(k) ? S.menuNumKey : S.menuKey, `<${k}>`) + " " + fg(S.menuDesc, label), `<${k}> ${label}`.length] as const);
  const cols: (typeof items)[] = [];
  for (let i = 0; i < items.length; i += left.length) cols.push(items.slice(i, i + left.length));
  const colW = cols.map((col) => Math.max(...col.map(([, n]) => n)) + 3);
  let fitCols = 0;
  for (let used = 0; fitCols < cols.length && used + colW[fitCols] <= MW; fitCols++) used += colW[fitCols];
  hintsShown = fitCols > 0;
  return left.map((l, r) => {
    let mid = "";
    for (let ci = 0; ci < fitCols; ci++) mid += fit(cols[ci][r]?.[0] ?? "", colW[ci]);
    const mark = logoW ? paintLogo(logo[r] ?? "", LOGO_W) + " " : "";
    // The hints and the logo at fixed columns (a cursor move), so a symbol a
    // terminal draws narrower or wider than counted can't shift them.
    return fit(l, LW - 1) + " " + (MW ? `\x1b[${LW + 1}G` + fit(mid, MW) : "") + (logoW ? `\x1b[${W - logoW + 1}G` + mark : "");
  });
}

/** The prompt box of a `:` command or `/` filter. */
function promptBox(W: number): string[] {
  const inp = input!;
  const hint = inp.mode === ":" ? completion(inp.text) : "";
  const line = " " + fg(S.label, inp.mode === ":" ? ":" : "/") + fg(S.value, inp.text) + band(S.value, S.cursorFg, hint ? hint[0] : " ") + dim(hint.slice(1));
  return frame(inp.mode === ":" ? fg(S.promptCommand, "command") : fg(S.promptFilter, "filter"), [line], W, 3, inp.mode === ":" ? S.promptCommand : S.promptFilter, true);
}

function centered(lines: string[], w: number, h: number): string[] {
  const top = Math.max(0, Math.floor((h - lines.length) / 2));
  return [...Array(top).fill(""), ...lines.map((l) => " ".repeat(Math.max(0, Math.floor((w - vis(l)) / 2))) + l)];
}

function modelsBody(w: number, h: number): { head: string; inner: string[] } {
  const list = shownModels();
  const head = title("Models", project?.name || "agent", list.length, filters.models || undefined);
  if (!list.length) {
    const spin = fg(S.warn, SPIN[Math.floor(Date.now() / 100) % SPIN.length]);
    const why = signedOut ? "not signed in · L signs in with your smartloop account"
      : sandbox.status === "pending" ? `${spin} your sandbox is starting · l shows its logs`
      : sandbox.status !== "running" ? `no sandbox running (${sandbox.status}) · u brings it all up, p picks the GPU first`
      : !proxy.startsWith("up") ? "the local proxy is down · r reconnects"
      : modelsNote ? fg(S.bad, `couldn't list the models: ${modelsNote}`) + dim("  (ctrl-r retries)")
      : !modelsLoaded ? `${spin} asking your agent for its models…`
      : filters.models ? `no models match /${filters.models}/ · esc clears the filter`
      : "your agent lists no models";
    return { head, inner: centered([why], w, h) };
  }
  // A download or switch under way shows in the STATE column.
  const rows = list.map((m) => {
    const r = modelRow(m), d = downloads.get(m.name);
    if (using === m.name && !d) r[5] = "switching…";
    else if (d) r[5] = d.percent != null ? `dl ${d.percent.toFixed(0)}%${d.status === "verifying" ? " verify" : ""}` : `dl ${d.status}`;
    return r;
  });
  const widths = columnWidths(MODEL_COLUMNS, rows, w - 2);
  const inner = [" " + fg(S.header, bold(layoutRow(MODEL_COLUMNS, widths)))];
  const room = Math.max(1, h - 1);
  const start = Math.max(0, Math.min(modelSel - Math.floor(room / 2), rows.length - room));
  for (let i = start; i < Math.min(rows.length, start + room); i++) {
    const text = " " + layoutRow(rows[i], widths);
    inner.push(i === modelSel ? band(S.cursorBg, S.cursorFg, fit(text, w)) : fg(S[TONE[modelState(list[i]).tone]], text));
  }
  return { head, inner };
}

function describeBody(v: View, w: number, h: number): { head: string; inner: string[] } {
  const m = models.find((x) => x.name === v.model);
  const head = title("Describe", "models", undefined) + fg(S.counter, ` ${v.model}`);
  if (!m) return { head, inner: centered([dim("this model is no longer listed · esc goes back")], w, h) };
  const KW = 16, VW = Math.max(10, w - KW - 3);
  const lines: string[] = [];
  for (const [k, val] of describeModel(m)) {
    if (!k) { lines.push(""); continue; }
    // Long values (the description) wrap under themselves.
    const words = val.split(" ");
    const parts: string[] = [];
    let line = "";
    for (const word of words) {
      if (line && line.length + 1 + word.length > VW) { parts.push(line); line = word; } else line = line ? `${line} ${word}` : word;
    }
    parts.push(line);
    parts.forEach((p, i) => lines.push(" " + fg(S.describeKey, (i ? "" : `${k}:`).padEnd(KW)) + " " + fg(S.describeValue, p)));
  }
  v.back = Math.min(v.back, Math.max(0, lines.length - h));
  return { head, inner: lines.slice(v.back, v.back + h) };
}

function logsBody(v: View, w: number, h: number): { head: string; inner: string[] } {
  const shownLogs = logs.filter((l) => lineInView(l, v));
  const head = title("Logs", v.model ? (v.all ? `all · ${v.model}` : v.model) : "all", shownLogs.length, filters.logs || undefined) +
    (v.back ? fg(S.menuDesc, ` ${v.back} back`) : "");
  const steps: string[] = [];
  if (splash) renderSteps(steps, w);
  const wait = v.back ? undefined : preparingLogs();
  const room = Math.max(1, h - steps.length - (wait ? 1 : 0));
  const rowsOf = (l: string) => (wrap ? wrapLog(l, w - 1) : [" " + fg(logColor(l), l.slice(0, w - 1))]);
  let shown: string[] = [];
  for (let i = shownLogs.length - v.back - 1; i >= 0 && shown.length < room; i--) shown = [...rowsOf(shownLogs[i]), ...shown];
  const inner = [...steps, ...shown.slice(-room)];
  if (wait) inner.push(" " + fg(S.warn, SPIN[Math.floor(Date.now() / 100) % SPIN.length]) + " " + dim(wait));
  else if (!shownLogs.length && v.model && !v.all) inner.push(dim(` nothing about ${v.model} yet · 0 shows all logs`));
  return { head, inner };
}

function plansBody(w: number): { head: string; inner: string[] } {
  const header = ["", "PLAN", "GPU", "PER HOUR", "STOPPED", "STATUS"];
  const rows = plans.map((p, i) => [`${p.name === plan ? "●" : " "}${i < 9 ? i + 1 : " "}`, p.name, p.gpu, p.price || "-", p.stopped || "-", p.status || "available"]);
  const widths = columnWidths(header, rows, w - 2);
  const inner = [" " + fg(S.header, bold(layoutRow(header, widths)))];
  rows.forEach((r, i) => {
    const text = " " + layoutRow(r, widths);
    inner.push(i === planSel ? band(S.cursorBg, S.cursorFg, fit(text, w)) : selectable(plans[i]) ? fg(plans[i].name === plan ? S.rowOk : S.rowInfo, text) : fg(S.rowDim, text));
  });
  inner.push("", dim(" On demand only: a box is never Spot, so Google can't reclaim it mid-run."));
  if (!plans.some((p) => p.price)) inner.push(dim(" (prices not available yet)"));
  return { head: title("Plans", "gpu", plans.length), inner };
}

function helpBody(v: View, h: number): { head: string; inner: string[] } {
  const sections: [string, [string, string][]][] = [
    ["MODELS", [["j/k ↑/↓", "select a model"], ["a", "use it: docent's project switches to it (downloads first if needed)"],
      ["D", "download it onto the GPU box"], ["x", "cancel its download"], ["d, enter", "describe it"], ["l", "its logs (0 there: all logs)"], ["/", "filter (!x: not x)"], ["ctrl-r", "refresh"]]],
    ["SANDBOX", [["u", "up: sandbox → GPU box → agent"], ["s", "stop (pause; disk kept)"], ["ctrl-d", "down: delete it all (asks)"], ["p", "pick the GPU plan"], ["L", "sign in"], ["i", "sign the agent in (web search)"], ["r", "reconnect docent"]]],
    ["GENERAL", [[":", "command: models logs plans use download skin share unshare newurl open close up [plan] stop down connect login signin help q q!"],
      ["t", "next theme: GitHub Dark (default), Catppuccin, Jade, then the rest (saved)"],
      [":skin", "list the skins; :skin <name> switches (saved); edits to a skin file show at once"],
      [":open", "let the sandbox's direct URL answer without the agent token; :close needs it again"],
      [":newurl", "a new address for your sandbox (the URL row, <hash>.smartloop.ai); the old one stops answering"],
      [":share", "a new public link (every up makes one, like ngrok's: the URL row); :unshare turns it off"], ["esc", "back"], ["?", "this help"], ["q", "quit"]]],
  ];
  const inner: string[] = [];
  for (const [name, keys] of sections) {
    inner.push(" " + fg(S.header, bold(name)));
    for (const [k, d] of keys) inner.push("   " + fg(S.menuKey, `<${k}>`.padEnd(12)) + " " + fg(S.menuDesc, d));
    inner.push("");
  }
  v.back = Math.min(v.back, Math.max(0, inner.length - h));
  return { head: title("Help") + " " + fg(S.scope, `t5m v${VERSION}`), inner: inner.slice(v.back) };
}

/** The bottom row: the view stack as k9s breadcrumbs, the flash at the right. */
/** The current view's hints in one line, as many as fit in `w`, then "? help". */
function shortHints(w: number): string {
  const tail = fg(S.menuKey, "?") + " " + fg(S.menuDesc, "help");
  let out = "", n = 6;
  for (const [k, label] of menu()) {
    if (k === "?") continue;
    const word = label.toLowerCase().split(" ")[0];
    const len = k.length + 1 + word.length + 2;
    if (n + len > w) break;
    out += fg(/^\d/.test(k) ? S.menuNumKey : S.menuKey, k) + " " + fg(S.menuDesc, word) + "  ";
    n += len;
  }
  return out + tail;
}

function crumbs(W: number): string {
  const parts = stack.map((v, i) => band(i === stack.length - 1 ? S.crumbActiveBg : S.crumbBg, S.crumbFg, ` <${v.kind}> `));
  if (login) parts.push(band(S.crumbActiveBg, S.crumbFg, " <login> "));
  const left = parts.join(" ");
  // The hints that didn't fit in the header, short, while nothing is flashing.
  const note = flash ? fg(S.flash, flash) : hintsShown ? "" : shortHints(W - vis(left) - 3);
  const gap = Math.max(1, W - vis(left) - vis(note) - 1);
  return fit(left + " ".repeat(gap) + note, W);
}

/** The y/N dialog of down, over the middle of the body. */
function dialog(inner: string[], w: number, h: number): void {
  const DW = Math.min(58, w - 4);
  const body = [
    "Delete your agent sandbox, the GPU box and its disk?",
    "Anything on them is lost; docent goes local again.",
    "",
    band(S.dangerBg, S.dangerFg, "  y  Delete  ") + "   " + band(S.cancelBg, S.cursorFg, "  n  Cancel  "),
  ];
  const box = frame(fg(S.bad, bold("Down")), body.map((l) => " " + l), DW, body.length + 2, S.dialogBorder);
  const top = Math.max(0, Math.floor((h - box.length) / 2));
  const pad = " ".repeat(Math.max(0, Math.floor((w - DW) / 2)));
  box.forEach((l, i) => { inner[top + i] = pad + l; });
}

/** The rows last drawn, and the size they were drawn for. */
let shown: string[] = [], shownW = 0, shownH = 0;

/** Draw from scratch at the next render (ctrl-l; a resize does it too). */
function redrawAll(): void { shown = []; shownW = 0; }

function render(): void {
  const W = process.stdout.columns || 100, H = process.stdout.rows || 30;
  const out = header(W);
  if (input) out.push(...promptBox(W));
  const bodyH = Math.max(3, H - out.length - 1);
  const w = W - 2, h = bodyH - 2;
  const v = cur();
  let body: { head: string; inner: string[] };
  if (login) {
    const inner: string[] = [];
    renderLogin(inner, w);
    body = { head: title("Login", "smartloop"), inner };
  } else if (v.kind === "models") body = modelsBody(w, h);
  else if (v.kind === "describe") body = describeBody(v, w, h);
  else if (v.kind === "logs") body = logsBody(v, w, h);
  else if (v.kind === "plans") body = plansBody(w);
  else body = helpBody(v, h);
  if (confirming) dialog(body.inner, w, h);
  out.push(...frame(body.head, body.inner, W, bodyH, S.border, true));
  out.length = Math.min(out.length, H - 1);
  out.push(crumbs(W));
  process.stdout.write(frameDiff(shown, out, W !== shownW || H !== shownH));
  shown = out; shownW = W; shownH = H;
}

// ---------------------------------------------------------------- main
// Alt screen, hide the cursor, no autowrap: a row a terminal draws wider than
// counted is clipped at the edge rather than wrapping and pushing the screen down.
process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l");
const restore = () => process.stdout.write("\x1b[?7h\x1b[?25h\x1b[?1049l");
process.on("exit", restore);
process.on("SIGINT", () => onKey("q"));
process.on("exit", () => running?.child.kill());
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  // A read can hold several keys (fast typing, a paste, ssh): one at a time.
  process.stdin.on("data", (d) => { for (const k of splitKeys(d.toString())) onKey(k); });
}

log("[tapetum] logs and GPU stats come from your sandbox through api.smartloop.ai, every few seconds");
void loadPlans();
applySkin(chosenSkin());
flash = "";
const tick = async () => { await sampleSandbox(); await sampleProxy(); render(); void sampleModels(); };
void tick();
setInterval(() => void tick(), 3_000);
// The API allows 5 telemetry reads per 10 s per account.
// 3 s: 3-4 asks per 10 s, under the API's 5, with room for a second one.
setInterval(() => void sampleTelemetry().then(render), 3_000);
setInterval(render, 1_000);
process.stdout.on("resize", render);
setTimeout(() => {
  if (signedOut) log("[tapetum] not signed in: press L to sign in with your smartloop account");
  else if (sandbox.status === "none") log("[tapetum] no sandbox yet: press u to bring it all up (sandbox → GPU box → agent), p to pick the GPU first");
}, 2_500);
// `t5m up` in a terminal lands here with --run up: start it, steps above the logs.
const runArg = process.argv.indexOf("--run");
if (runArg > 0 && process.argv[runArg + 1]) {
  if (process.argv[runArg + 1] === "up") startUp();
  else runCommand(process.argv[runArg + 1]);
}
// The steps' spinner wants faster frames than the 1 s data tick.
setInterval(() => { if ((splash && !splash.result) || preparingLogs() || login || (cur().kind === "models" && !shownModels().length)) render(); }, 120);
render();
