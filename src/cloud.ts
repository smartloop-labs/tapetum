/**
 * tapetum's managed cloud: your smartloop account runs the agent in a cloud
 * sandbox next to a GPU box, billed to your smartloop credits. This device
 * needs only Docent: no Luxor or gpushed tools, keys or logins.
 *
 *   t5m login    sign in with a code, as Docent's /login does
 *   t5m up       create (or wake) the sandbox and its GPU box, then
 *                    serve it on localhost:38540 for Docent
 *   t5m status   what's running
 *   t5m stop     pause the sandbox (the GPU box stops when idle)
 *
 * The sandbox runs until you stop it. If it is paused any other way, the
 * proxy wakes it when Docent next asks for something (wakeSandbox).
 *   t5m down     end the sandbox and its GPU box
 *
 * Usage: tsx src/cloud.ts <login|logout|up|status|stop|down|proxy [--detach]>
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BootLog, stepText } from "./bootlog.js";
import { ConversationSync, cloudDown, localEngine, turnOf } from "./handoff.js";

const API = (process.env.TAPETUM_API ?? "https://api.smartloop.ai").replace(/\/+$/, "");
const STATE = process.env.TAPETUM_STATE_DIR ?? join(homedir(), ".config", "tapetum");
const AUTH_FILE = join(STATE, "auth.json");
const CLOUD_FILE = join(STATE, "cloud.json");
/** There while the sandbox is paused with `t5m stop`: the proxy leaves it paused. */
const STOPPED_FILE = join(STATE, "stopped");
const PORT = Number(process.env.TAPETUM_AGENT_PORT ?? 38540);
const CLIENT_ID = "tapetum";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

interface Auth {
  access_token: string;
  refresh_token: string;
}
export interface Cloud {
  preview_url: string;
  agent_token: string;
  /** The workspace whose sandbox it is (the proxy serves that one). */
  workspace?: string;
}
/** A workspace as the API answers it: each its own sandbox, box and address. */
export interface Workspace {
  id: string;
  name: string;
  description: string | null;
  /** The base (decision) model its sandbox uses; null for slp's default. */
  base_model?: string | null;
  /** The embedding GGUF's file name; null for slp's default. */
  embedding_model?: string | null;
  default: boolean;
  url: string | null;
  url_ready: boolean;
  /** Its sandbox's status, or null for none. */
  status: string | null;
}

/**
 * The workspace this run is for: `-w <name>` (the t5m script exports it as
 * TAPETUM_WORKSPACE), else the account's default (the API's choice).
 */
export function workspaceName(): string {
  return process.env.TAPETUM_WORKSPACE?.trim() ?? "";
}

/** `path` with ?workspace= when this run names one and it is a sandbox route. */
export function withWorkspace(path: string, ws = workspaceName()): string {
  if (!ws || !/^\/v1\/sandbox(\/|\?|$)/.test(path) || path.startsWith("/v1/sandbox/plans")) return path;
  return `${path}${path.includes("?") ? "&" : "?"}workspace=${encodeURIComponent(ws)}`;
}
export interface Sandbox {
  id: string;
  status: string;
  plan?: string;
  preview_url: string | null;
  agent_token?: string;
  /** Its public share link (/v1/s/<id>), when it's shared. */
  share_url?: string | null;
  /** Its URL answers without the agent token (t5m open). */
  open?: boolean;
  /** The account's own address, https://<hash>.smartloop.ai: no token, from any machine. */
  url?: string | null;
  /** Whether that address answers yet (the sandbox has set it up). */
  url_ready?: boolean;
  progress: string | null;
  error: string | null;
}

/**
 * Make (or replace) the sandbox's share link, like ngrok's: anyone with it
 * reaches the agent's API, no sign-in. With `off`, turn it off. The link, or
 * null.
 */
export async function share(off = false): Promise<string | null> {
  const r = await api<{ share_url: string | null }>(off ? "DELETE" : "POST", "/v1/sandbox/share");
  return r.share_url;
}

/**
 * Let the sandbox's own URL answer without the agent token, or (`open`
 * false) require it again. Applied at once in a running sandbox.
 */
export async function openSandbox(open: boolean): Promise<{ open: boolean; applied: boolean }> {
  return api<{ open: boolean; applied: boolean }>("POST", "/v1/sandbox/open", { open });
}

/**
 * A new address for the account's sandbox (https://<hash>.smartloop.ai); the
 * old one stops answering. Null until the sandbox has set its address up.
 */
export async function newUrl(): Promise<string | null> {
  return (await api<{ url: string | null }>("POST", "/v1/sandbox/url")).url;
}

// ------------------------------------------------------------- workspaces

export async function listWorkspaces(): Promise<Workspace[]> {
  return (await api<{ workspaces: Workspace[] }>("GET", "/v1/workspaces")).workspaces;
}

const wsPath = (name: string) => `/v1/workspaces/${encodeURIComponent(name)}`;

/**
 * Whether the local proxy (and so plain `docent`) is for this run's
 * workspace: what stop and down end on this machine only then.
 */
export async function servesThis(): Promise<boolean> {
  const cloud = load<Cloud>(CLOUD_FILE);
  if (!cloud) return false;
  const want = workspaceName();
  if (cloud.workspace && want) return cloud.workspace.toLowerCase() === want.toLowerCase();
  // Named on one side only: ask which one the default is.
  const def = (await listWorkspaces()).find((w) => w.default)?.name;
  return (cloud.workspace ?? def)?.toLowerCase() === (want || def)?.toLowerCase();
}

function workspaceLine(w: Workspace, proxied: string | undefined): string {
  const state = w.status === "running" && w.url_ready ? "running" : w.status === "running" || w.status === "pending" ? "starting" : w.status ?? "stopped";
  const marks = [w.default ? "default" : "", proxied?.toLowerCase() === w.name.toLowerCase() ? "docent" : ""].filter(Boolean).join(", ");
  return `${w.default ? "*" : " "} ${w.name.padEnd(16)} ${state.padEnd(9)} ${(w.url ?? "-").padEnd(42)} ${marks ? `(${marks}) ` : ""}${w.description ?? ""}`.trimEnd();
}

const NEW_USAGE = "t5m workspace new <name> [-d <text>] [--base-model <m>] [--embedding-model <file.gguf>] [--default]";
const EDIT_USAGE = "t5m workspace edit <name> [--name <n>] [-d <text>] [--base-model <m>|default] [--embedding-model <f>|default]";

function modelsLine(w: Workspace): string {
  return `${w.base_model ?? "default"}, embeddings ${w.embedding_model ?? "default"}`;
}

/** `t5m workspace ...`: list, make, choose the default, describe, remove. */
async function workspaceCommand(args: string[]): Promise<void> {
  const [sub = "ls", ...rest] = args;
  // -d <text> / --description <text>, --default: anywhere after the name.
  const flag = (names: string[]) => {
    const i = rest.findIndex((a) => names.includes(a));
    if (i < 0) return undefined;
    const v = rest[i + 1];
    rest.splice(i, 2);
    return v ?? "";
  };
  const has = (name: string) => {
    const i = rest.indexOf(name);
    if (i >= 0) rest.splice(i, 1);
    return i >= 0;
  };
  switch (sub) {
    case "ls":
    case "list": {
      const list = await listWorkspaces();
      const proxied = load<Cloud>(CLOUD_FILE)?.workspace;
      for (const w of list) {
        console.log(workspaceLine(w, proxied));
        if (w.base_model || w.embedding_model) console.log(`    models: ${modelsLine(w)}`);
      }
      return console.error("* the default (t5m and Studio use it without -w). Docent: /workspace picks one.");
    }
    case "new":
    case "create": {
      const description = flag(["-d", "--description"]);
      const base_model = flag(["--base-model", "-m"]);
      const embedding_model = flag(["--embedding-model", "-e"]);
      const makeDefault = has("--default");
      const [name] = rest;
      if (!name) throw new Error(`usage: ${NEW_USAGE}`);
      const r = await api<{ workspace: Workspace }>("POST", "/v1/workspaces", {
        name,
        description: description ?? null,
        base_model: base_model ?? null,
        embedding_model: embedding_model ?? null,
        default: makeDefault,
      });
      console.log(workspaceLine(r.workspace, undefined));
      return console.error(`Made. Start it with: t5m up -w ${r.workspace.name}`);
    }
    case "use":
    case "default": {
      const [name] = rest;
      if (!name) throw new Error("usage: t5m workspace use <name>");
      const r = await api<{ workspace: Workspace }>("PATCH", wsPath(name), { default: true });
      return console.log(`${r.workspace.name} is your default workspace: t5m and Studio use it without -w.`);
    }
    case "edit":
    case "rename":
    case "describe": {
      const description = flag(["-d", "--description"]);
      const base_model = flag(["--base-model", "-m"]);
      const embedding_model = flag(["--embedding-model", "-e"]);
      const newName = sub === "rename" ? rest[1] : flag(["--name"]);
      const [name] = rest;
      if (!name || (description === undefined && base_model === undefined && embedding_model === undefined && !newName)) {
        throw new Error(`usage: ${EDIT_USAGE}`);
      }
      const body: Record<string, unknown> = {};
      if (newName) body.name = newName;
      if (description !== undefined) body.description = description || null;
      // "" (or "default") goes back to slp's own model.
      const model = (v: string) => (v === "" || v === "default" ? null : v);
      if (base_model !== undefined) body.base_model = model(base_model);
      if (embedding_model !== undefined) body.embedding_model = model(embedding_model);
      const r = await api<{ workspace: Workspace }>("PATCH", wsPath(name), body);
      console.log(workspaceLine(r.workspace, load<Cloud>(CLOUD_FILE)?.workspace));
      if (base_model !== undefined || embedding_model !== undefined) {
        console.error(`Models: ${modelsLine(r.workspace)}. They apply from its next sandbox (t5m down -w ${r.workspace.name}, then up).`);
      }
      return;
    }
    case "rm":
    case "delete": {
      const yes = has("-y");
      const [name] = rest;
      if (!name) throw new Error("usage: t5m workspace rm <name> [-y]");
      if (!yes) throw new Error(`this ends ${name}'s sandbox, deletes its GPU box and disk, and its address stops answering; run again with -y`);
      const cloud = load<Cloud>(CLOUD_FILE);
      await api("DELETE", wsPath(name));
      if (cloud?.workspace?.toLowerCase() === name.toLowerCase()) {
        await stopProxy();
        rmSync(CLOUD_FILE, { force: true });
        rmSync(STOPPED_FILE, { force: true });
      }
      return console.log(`Workspace ${name} is being removed.`);
    }
    default:
      throw new Error(`usage: t5m workspace [ls | ${NEW_USAGE.slice(14)} | use <name> | ${EDIT_USAGE.slice(14)} | rm <name> -y]`);
  }
}

/** An error already shown to the user (as a [FAILED] line). */
class Reported extends Error {}

/** The proxy's own path: its pid and the sandbox it serves. */
const WHOAMI = "/__tapetum/proxy";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function save(file: string, data: unknown): void {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function load<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    return j.detail ?? j.error_description ?? j.error ?? text;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}

// A signed-in call; a stale access token is refreshed once and retried.
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiRaw(method, path, body === undefined ? undefined : JSON.stringify(body), "application/json");
  if (!res.ok) throw new ApiError(res.status, await errorText(res));
  return (await res.json()) as T;
}

/** The same, with a body of any type, and the answer as it comes (any status). */
export async function apiRaw(method: string, path: string, body?: string | Uint8Array, type?: string): Promise<Response> {
  let auth = load<Auth>(AUTH_FILE);
  if (!auth) throw new ApiError(401, "not signed in; run: t5m login");
  const call = (a: Auth) =>
    fetch(`${API}${withWorkspace(path)}`, {
      method,
      headers: {
        authorization: `Bearer ${a.access_token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": type ?? "application/octet-stream" }),
      },
      body,
    });
  let res = await call(auth);
  if (res.status === 401) {
    const r = await fetch(`${API}/v1/auth/jwt/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: auth.refresh_token }),
    });
    if (!r.ok) throw new ApiError(401, "your sign-in has expired; run: t5m login");
    auth = (await r.json()) as Auth;
    save(AUTH_FILE, auth);
    res = await call(auth);
  }
  return res;
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
  } catch {
    // no browser here: the printed link is enough
  }
}

/** A sign-in's code and the page to confirm it on. */
export interface DeviceCode {
  url: string;
  user_code: string;
  expires_at: number;
}

// Sign in with a code (RFC 8628), as Docent's /login does: show the code and
// the page to confirm it on (from any device), then collect the tokens.
// `onCode` shows them (the CLI prints, the dashboard draws a panel); `signal`
// cancels the wait. Resolves to the account's email, when the API gives it.
export async function deviceLogin(onCode: (c: DeviceCode) => void, signal?: AbortSignal): Promise<string | undefined> {
  const res = await fetch(`${API}/v1/auth/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
    signal,
  });
  if (!res.ok) throw new Error(`could not start sign-in: ${await errorText(res)}`);
  const started = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };
  const url = started.verification_uri_complete ?? started.verification_uri;
  const deadline = Date.now() + ((started.expires_in ?? 600) + 10) * 1000;
  onCode({ url, user_code: started.user_code, expires_at: deadline - 10_000 });
  openBrowser(url);

  let interval = (started.interval ?? 5) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    signal?.throwIfAborted();
    const r = await fetch(`${API}/v1/auth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: DEVICE_GRANT, device_code: started.device_code, client_id: CLIENT_ID }),
      signal,
    });
    const body = (await r.json().catch(() => ({}))) as Partial<Auth> & { error?: string; error_description?: string };
    if (r.ok && body.access_token && body.refresh_token) {
      save(AUTH_FILE, { access_token: body.access_token, refresh_token: body.refresh_token });
      const me = await api<{ email?: string }>("GET", "/v1/users/me").catch(() => ({ email: undefined }));
      return me.email;
    }
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5000;
      continue;
    }
    throw new Error(`sign-in failed: ${body.error_description ?? body.error ?? `HTTP ${r.status}`}`);
  }
  throw new Error("timed out waiting for the code to be confirmed");
}

async function login(): Promise<void> {
  const email = await deviceLogin((c) => console.log(`To sign in, open ${c.url} and confirm the code ${c.user_code}`));
  console.log(`Signed in${email ? ` as ${email}` : ""}.`);
}

type Box = { status: string; plan: string; ip: string | null };
export async function getSandbox(): Promise<{ sandbox: Sandbox; box: Box | null; workspace?: Workspace | null } | null> {
  try {
    const r = await api<{ sandbox: Sandbox | null; box: Box | null; workspace?: Workspace }>("GET", "/v1/sandbox");
    return r.sandbox ? { sandbox: r.sandbox, box: r.box ?? null, workspace: r.workspace ?? null } : null;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

async function up(): Promise<void> {
  const log = new BootLog(process.stdout, Date.now, process.env, "40min");
  rmSync(STOPPED_FILE, { force: true });
  try {
    let cur = await getSandbox();
    if (!cur || cur.sandbox.status === "failed") {
      const plan = process.env.TAPETUM_PLAN;
      log.step(`Requesting your agent sandbox and ${plan ? `${plan.toUpperCase()} ` : ""}GPU box`);
      await api("POST", "/v1/sandbox", plan ? { plan } : {});
    } else if (cur.sandbox.status === "paused") {
      log.step("Waking your agent sandbox");
      await api("POST", "/v1/sandbox/resume", {});
    } else if (cur.sandbox.status === "running") {
      // Running as far as the API knows; if it was paused underneath, this
      // wakes it. 409: it really is running.
      await api("POST", "/v1/sandbox/resume", {}).catch((e) => {
        if (!(e instanceof ApiError && e.status === 409)) throw e;
      });
    }

    // Setup reports each step; a new box takes a few minutes.
    const deadline = Date.now() + 40 * 60 * 1000;
    for (;;) {
      cur = await getSandbox();
      if (!cur) throw new Error("the sandbox disappeared while starting");
      const sb = cur.sandbox;
      if (sb.status === "failed") throw new Error(sb.error ?? "setup failed");
      if (sb.status === "running" && sb.preview_url && sb.agent_token) {
        save(CLOUD_FILE, { preview_url: sb.preview_url, agent_token: sb.agent_token, workspace: cur.workspace?.name } satisfies Cloud);
        break;
      }
      const text = stepText(sb.progress, sb.status);
      if (text) log.step(text);
      if (Date.now() > deadline) throw new Error("timed out waiting for the sandbox; see: t5m status");
      await sleep(2000);
    }
    log.ok();
    log.ok(`Reached target: agent sandbox${cur.box ? ` + ${cur.box.plan.toUpperCase()} GPU box` : ""}`);
    log.step(`Starting the local proxy on localhost:${PORT}`);
    await startProxy();
    log.ok();
    // A public https link, like ngrok's, made on every up that has none:
    // many tools won't call http or localhost. Not having one doesn't stop
    // the agent, so a failure here only says so.
    if (!cur.sandbox.share_url) {
      log.step("Making your public link");
      try {
        const link = await share();
        log.ok(link ? `Public link: ${link}` : undefined);
      } catch (e) {
        log.fail(`no public link (${e instanceof Error ? e.message : e}); make one with: t5m share`);
      }
    }
  } catch (e) {
    log.fail(e instanceof Error ? e.message : String(e));
    log.stop();
    process.exitCode = 1;
    throw new Reported();
  }
  log.stop();
}

/** What waking a sandbox needs; the tests give their own. */
export interface WakeDeps {
  get?: typeof getSandbox;
  resume?: () => Promise<unknown>;
  /** Paused with `t5m stop`: left alone. */
  stopped?: () => boolean;
  say?: (line: string) => void;
  pollMs?: number;
  timeoutMs?: number;
}

/**
 * Wake a sandbox that stopped answering, for the proxy: resume it when it is
 * paused (out of credit and resumed later, paused from another computer, or
 * by the cloud itself), wait for it to run, and give where it is now. Null
 * when there is nothing to wake: none, a failed one, one really running, or
 * one paused with `t5m stop`.
 */
export async function wakeSandbox(deps: WakeDeps = {}): Promise<Cloud | null> {
  const get = deps.get ?? getSandbox;
  const resume = deps.resume ?? (() => api("POST", "/v1/sandbox/resume", {}));
  const say = deps.say ?? (() => {});
  if ((deps.stopped ?? (() => existsSync(STOPPED_FILE)))()) return null;
  const cur = await get();
  if (!cur || cur.sandbox.status === "failed") return null;
  if (cur.sandbox.status !== "pending") {
    // "running" too: the API may not know yet that it was paused. It answers
    // 409 for one that runs.
    try {
      await resume();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) return null;
      if (e instanceof ApiError && e.status === 402) {
        say(`your sandbox is paused and can't be woken: ${e.message}`);
        return null;
      }
      throw e;
    }
    say(cur.sandbox.status === "paused" ? "your sandbox was paused: waking it" : "your sandbox stopped answering: waking it");
  }
  const deadline = Date.now() + (deps.timeoutMs ?? 40 * 60 * 1000);
  for (;;) {
    const sb = (await get())?.sandbox;
    if (!sb || sb.status === "failed" || sb.status === "paused") {
      say(`your sandbox didn't wake${sb?.error ? `: ${sb.error}` : sb ? ` (it is ${sb.status})` : " (it is gone)"}; try: t5m up`);
      return null;
    }
    if (sb.status === "running" && sb.preview_url && sb.agent_token) {
      say("your sandbox is awake");
      return { preview_url: sb.preview_url, agent_token: sb.agent_token };
    }
    if (Date.now() > deadline) throw new Error("timed out waiting for it");
    await sleep(deps.pollMs ?? 3000);
  }
}

/** What the local proxy says: down, or the agent's HTTP status and detail. */
async function probe(): Promise<{ status: number; detail: string } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(5000) });
    let detail = "";
    if (!r.ok) {
      const body = await r.text();
      try {
        detail = String(JSON.parse(body).detail ?? body);
      } catch {
        detail = body;
      }
    }
    return { status: r.status, detail: detail.slice(0, 300) };
  } catch {
    return null;
  }
}

export async function healthy(): Promise<boolean> {
  return (await probe())?.status === 200;
}

// The local end Docent talks to: every request goes to the sandbox's preview
// URL with the agent token (replacing any Authorization Docent sent), and the
// answer streams back as it comes (SSE). A chat's conversation is copied in
// before the turn and out after it (handoff.ts); a request the cloud doesn't
// answer goes to the local engine instead, with Docent's own headers, while
// the sandbox is woken (opts.wake) if it was paused.
export function createProxy(cloud: Cloud, opts: ProxyOptions = {}): http.Server {
  let target = new URL(cloud.preview_url);
  let client: typeof http | typeof https = target.protocol === "http:" ? http : https;
  let base = target.pathname.replace(/\/$/, "");
  const say = opts.say ?? ((l: string) => console.log(`[tapetum] ${l}`));

  // One wake at a time, and a pause between them: a sandbox that can't be
  // woken (no credit, really down) isn't asked again on every request.
  let waking = false;
  let nextWake = 0;
  const wake = (path: string): boolean => {
    // Health checks (Docent's, `t5m status`) don't wake it: work does.
    if (!opts.wake || /^\/health(\?|$)/.test(path)) return false;
    if (waking) return true;
    if (Date.now() < nextWake) return false;
    waking = true;
    opts
      .wake()
      .then((c) => {
        if (!c) return;
        cloud = c;
        target = new URL(c.preview_url);
        client = target.protocol === "http:" ? http : https;
        base = target.pathname.replace(/\/$/, "");
      })
      .catch((e) => say(`couldn't wake your sandbox (${e instanceof Error ? e.message : e})`))
      .finally(() => {
        waking = false;
        nextWake = Date.now() + (opts.wakeEveryMs ?? 30_000);
      });
    return true;
  };
  const sync = opts.sync ?? new ConversationSync(apiRaw, say);
  const local = opts.localEngine ?? (() => localEngine(STATE, say));
  let handedOff = false;

  const toLocal = async (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse, why: string) => {
    const wakingIt = wake(req.url ?? "/");
    const port = await local();
    if (!port) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      const next = wakingIt ? "it is being woken, try again in a minute" : "try: t5m up";
      return res.end(JSON.stringify({ detail: `tapetum: can't reach your sandbox (${why}), and there is no local engine to hand off to; ${next}` }));
    }
    if (!handedOff) say(`your sandbox isn't answering (${why}): handed off to your local engine`);
    handedOff = true;
    const up = http.request(
      { hostname: "127.0.0.1", port, method: req.method, path: req.url ?? "/", headers: { ...req.headers, host: `127.0.0.1:${port}` } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: `tapetum: your local engine failed too (${e.message})` }));
    });
    up.end(body);
  };

  return http.createServer((req, res) => {
    // Which proxy this is, so tapetum can replace one serving an old sandbox.
    if (req.url === WHOAMI) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ pid: process.pid, target: target.host }));
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const turn = turnOf(req.url ?? "/", body);
      if (turn) await sync.before(turn);
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: target.host,
        authorization: `Bearer ${cloud.agent_token}`,
        "content-length": String(body.length),
      };
      delete headers["transfer-encoding"];
      const upstream = client.request(
        { hostname: target.hostname, port: target.port || undefined, method: req.method, path: base + (req.url ?? "/"), headers },
        (r) => {
          if (cloudDown(r.statusCode)) {
            r.resume();
            return void toLocal(req, body, res, `HTTP ${r.statusCode}`);
          }
          if (handedOff) say("your sandbox answers again: back on the cloud engine");
          handedOff = false;
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
          if (turn) r.on("end", () => void sync.after(turn));
        },
      );
      upstream.on("error", (e) => void toLocal(req, body, res, e.message));
      upstream.end(body);
    });
  });
}

export interface ProxyOptions {
  say?: (line: string) => void;
  sync?: Pick<ConversationSync, "before" | "after">;
  localEngine?: () => Promise<number | null>;
  /** Wakes a sandbox that isn't answering; resolves to where it is once it runs (wakeSandbox). */
  wake?: () => Promise<Cloud | null>;
  /** The least time between two wakes (30 s). */
  wakeEveryMs?: number;
}

function serveProxy(cloud: Cloud): void {
  // Its calls (waking, conversations) are for the workspace it serves.
  if (cloud.workspace) process.env.TAPETUM_WORKSPACE = cloud.workspace;
  const say = (l: string) => console.log(`[tapetum] ${l}`);
  const wake = async () => {
    const c = await wakeSandbox({ say });
    if (c) save(CLOUD_FILE, { ...c, workspace: cloud.workspace });
    return c;
  };
  createProxy(cloud, { say, wake }).listen(PORT, "127.0.0.1", () => {
    // Written once listening: a proxy that couldn't take the port leaves no pid.
    writeFileSync(join(STATE, "proxy.pid"), String(process.pid));
    console.log(`tapetum proxy on http://127.0.0.1:${PORT} -> your sandbox`);
  });
}

/** The tapetum proxy listening on the port, if any. */
async function runningProxy(): Promise<{ pid: number; target: string } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}${WHOAMI}`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { pid?: unknown; target?: unknown };
    return typeof j.pid === "number" && typeof j.target === "string" ? { pid: j.pid, target: j.target } : null;
  } catch {
    return null;
  }
}

async function startProxy(): Promise<void> {
  const cloud = load<Cloud>(CLOUD_FILE);
  const running = await runningProxy();
  if (running && cloud && running.target === new URL(cloud.preview_url).host && (await healthy())) return;
  // One serving another (older) sandbox, or a broken one: replace it,
  // and whatever else of tapetum's or the local agent holds the port.
  await stopProxy();
  await freePort();
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "proxy"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  let last: Awaited<ReturnType<typeof probe>> = null;
  for (let i = 0; i < 30; i++) {
    last = await probe();
    if (last?.status === 200) return;
    await sleep(1000);
  }
  if (last) throw new Error(`your agent answered HTTP ${last.status}${last.detail ? `: ${last.detail}` : ""}`);
  throw new Error(`the local proxy on port ${PORT} didn't start (is something else using the port?)`);
}

/** The pids listening on a TCP port on this machine (lsof, else ss). */
function listeners(port: number): number[] {
  const run = (cmd: string, args: string[]) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch (e) {
      return (e as { stdout?: string }).stdout ?? "";
    }
  };
  let out = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (!out.trim()) out = [...run("ss", ["-ltnpH", `sport = :${port}`]).matchAll(/pid=(\d+)/g)].map((m) => m[1]).join("\n");
  return [...new Set(out.split(/\s+/).filter(Boolean).map(Number))].filter((n) => n > 0 && n !== process.pid);
}

function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** Which of tapetum's own (a proxy, any version) or the local agent's (docent, slp) a command line is. */
export function replaceable(cmd: string): boolean {
  return /cloud\.ts proxy|tapetum.*proxy/.test(cmd) || /(^|\/)(docent|slp)(\s|$)/.test(cmd);
}

/**
 * Free the port for the proxy: stop what holds it when that is a tapetum
 * proxy (one serving an older sandbox included) or the local agent, which
 * tapetum stands in for. Anything else is left alone and named.
 */
async function freePort(): Promise<void> {
  for (const pid of listeners(PORT)) {
    const cmd = commandOf(pid);
    if (!replaceable(cmd)) {
      throw new Error(`port ${PORT} is in use by another program (pid ${pid}: ${cmd.slice(0, 120)}); stop it, or set TAPETUM_AGENT_PORT`);
    }
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  for (let i = 0; i < 30 && listeners(PORT).length > 0; i++) await sleep(100);
}

/** Stop the tapetum proxy: the one answering on the port, and the pid file's. */
async function stopProxy(): Promise<void> {
  const pids = new Set<number>();
  const running = await runningProxy();
  if (running) pids.add(running.pid);
  const f = join(STATE, "proxy.pid");
  if (existsSync(f)) pids.add(Number(readFileSync(f, "utf8")));
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  rmSync(f, { force: true });
  for (let i = 0; i < 20 && running && (await runningProxy()); i++) await sleep(100);
}

async function status(): Promise<void> {
  const cur = await getSandbox();
  const w = workspaceName();
  if (!cur) return console.log(`No agent sandbox${w ? ` in ${w}` : ""}. Start one with: t5m up${w ? ` -w ${w}` : ""}`);
  const sb = cur.sandbox;
  if (cur.workspace) console.log(`Workspace ${cur.workspace.name}${cur.workspace.default ? " (default)" : ""}${cur.workspace.url ? `: ${cur.workspace.url}` : ""}`);
  console.log(`Sandbox ${sb.id}: ${sb.status}${sb.progress ? ` (${sb.progress})` : ""}${sb.error ? ` - ${sb.error}` : ""}`);
  if (cur.box) console.log(`GPU box (${cur.box.plan}): ${cur.box.status}`);
  console.log(`Local agent: ${(await healthy()) ? `http://localhost:${PORT}` : "not connected (t5m up)"}`);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "login":
      return login();
    case "logout":
      rmSync(AUTH_FILE, { force: true });
      return console.log("Signed out.");
    case "up":
      return up();
    case "status":
      return status();
    case "stop": {
      // The proxy only when it serves this workspace: another's keeps going.
      const local = await servesThis();
      if (local) {
        await stopProxy();
        // Paused on purpose: a proxy started later leaves it paused.
        save(STOPPED_FILE, { at: new Date().toISOString() });
      }
      await api("POST", "/v1/sandbox/pause", {});
      return console.log(`Paused. Wake it with: t5m up${workspaceName() ? ` -w ${workspaceName()}` : ""}`);
    }
    case "down": {
      if (await servesThis()) {
        await stopProxy();
        rmSync(CLOUD_FILE, { force: true });
        rmSync(STOPPED_FILE, { force: true });
      }
      try {
        await api("DELETE", "/v1/sandbox");
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      return console.log("Its agent sandbox and GPU box are being removed; a new up starts fresh at once.");
    }
    case "serves":
      // For the t5m script: exit 0 when the local proxy is this workspace's.
      process.exitCode = (await servesThis()) ? 0 : 1;
      return;
    case "workspace":
    case "workspaces":
    case "ws":
      return workspaceCommand(args);
    case "token": {
      // The agent token, for calling the sandbox's direct URL:
      // curl -H "Authorization: Bearer $(t5m token)" <url>/health
      const cloud = load<Cloud>(CLOUD_FILE);
      if (!cloud) throw new Error("no sandbox yet; run: t5m up");
      return console.log(cloud.agent_token);
    }
    case "open": {
      const on = args[0] !== "off";
      const r = await openSandbox(on);
      if (!on) return console.log("Closed: your sandbox's direct URL needs the agent token again.");
      console.log(r.applied ? "Open: your sandbox's direct URL answers without the agent token." : "Saved: your sandbox's direct URL opens when the sandbox next starts.");
      return console.error("Anyone who learns that address can use your agent (billed to you). Close it: t5m open off");
    }
    case "share": {
      const off = args[0] === "off";
      const url = await share(off);
      if (off) return console.log("Share link turned off.");
      console.log(url);
      return console.error("Anyone with this link can use your agent (billed to you). A new one: t5m share; off: t5m share off");
    }
    case "url": {
      if (args[0] === "new") {
        const url = await newUrl();
        console.log(url ?? "A new address is saved: your sandbox answers at it once it has started.");
        return console.error("The old address no longer answers.");
      }
      const cur = await getSandbox();
      const url = cur?.sandbox.url;
      if (!url && cur?.sandbox.share_url) {
        console.log(cur.sandbox.share_url);
        return console.error("Your public link: your agent from any machine, no token (billed to you). A new one: t5m share");
      }
      if (!url) return console.error(cur ? "Your sandbox has no address yet: it gets one as it starts." : "No sandbox: t5m up");
      console.log(url);
      if (cur?.sandbox.url_ready === false) return console.error("It answers once your sandbox is up (t5m up). A new one: t5m url new");
      return console.error("Your agent from any machine, no token (billed to you). A new one: t5m url new");
    }
    case "proxy": {
      const cloud = load<Cloud>(CLOUD_FILE);
      if (!cloud) throw new Error("no sandbox to connect to; run: t5m up");
      if (args.includes("--detach")) return startProxy();
      return serveProxy(cloud);
    }
    default:
      console.error("Usage: tsx src/cloud.ts <login|logout|up|status|stop|down|open [off]|share [off]|url [new]|token|workspace ...|serves|proxy [--detach]>");
      process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    if (!(e instanceof Reported)) console.error(`tapetum: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
