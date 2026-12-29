/**
 * The models the sandbox's agent serves, for the dashboard's Models view:
 * the agent's catalog (GET /v1/models) joined with its workspace state
 * (GET /v1/models/workspace: downloaded, active), both read through the
 * local proxy, which adds the agent's token.
 *
 * Pure helpers (rows, describe text, log matching, `:` commands) live here
 * so they can be tested without the screen.
 */

/** One model, as the agent's two lists describe it together. */
export interface Model {
  name: string;
  model_id: string;
  display_name?: string | null;
  description?: string | null;
  size?: string | null;
  type?: string; // "local" | "remote"
  access_level?: string | null; // free | free_login | pro | internal
  is_accessible?: boolean;
  enabled?: boolean;
  capabilities?: string[];
  thinking?: boolean | null;
  recommended?: boolean;
  url?: string | null;
  context_length?: number | null;
  n_ctx?: number | null;
  param_size_b?: number | null;
  param_size_estimated?: boolean;
  active_param_size_b?: number | null;
  attention?: string | null;
  cloud?: boolean;
  cloud_variant?: boolean;
  local?: boolean;
  sha256?: string | null;
  // from the workspace list
  downloaded?: boolean;
  is_active?: boolean;
}

interface WorkspaceModel { model_name: string; downloaded?: boolean; is_active?: boolean; enabled?: boolean }

/** The catalog with each model's workspace state; workspace-only models too. */
export function joinModels(catalog: Model[], workspace: WorkspaceModel[]): Model[] {
  const ws = new Map(workspace.map((w) => [w.model_name, w]));
  const out = catalog.map((m) => {
    const w = ws.get(m.name);
    ws.delete(m.name);
    return w ? { ...m, downloaded: w.downloaded, is_active: w.is_active, enabled: w.enabled ?? m.enabled } : m;
  });
  // Registered here but no longer in the catalog: still worth seeing.
  for (const w of ws.values()) out.push({ ...(w as unknown as Model), name: w.model_name, model_id: (w as { model_id?: string }).model_id ?? "" });
  return out;
}

/** A call to the agent at `base` (the local proxy); its JSON answer, or an error with its detail. */
export async function agent<T>(base: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!r.ok) {
    const text = (await r.text().catch(() => "")).slice(0, 200);
    let detail = text;
    try { detail = (JSON.parse(text) as { detail?: string; message?: string }).detail ?? text; } catch { /* plain text */ }
    throw new Error(`${path}: ${r.status}${detail ? ` ${detail}` : ""}`);
  }
  return (await r.json().catch(() => ({}))) as T;
}

/** The project the agent works in now (docent's), if any. */
export interface Project { id: string; name?: string | null; cwd?: string | null }

export async function currentProject(base: string, signal?: AbortSignal): Promise<Project | undefined> {
  const r = await agent<{ projects?: (Project & { current?: boolean; system?: boolean })[] }>(base, "GET", "/v1/projects", undefined, signal);
  const ps = r.projects ?? [];
  return ps.find((p) => p.current) ?? ps.find((p) => !p.system);
}

/**
 * The agent's models: the catalog with the workspace's state, and where
 * there's a current project, its enabled and active model over that.
 */
export async function fetchModels(base: string, signal?: AbortSignal): Promise<{ models: Model[]; project?: Project }> {
  const get = <T>(path: string) => agent<T>(base, "GET", path, undefined, signal);
  const [catalog, workspace, project] = await Promise.all([
    get<Model[]>("/v1/models"),
    get<WorkspaceModel[]>("/v1/models/workspace").catch(() => [] as WorkspaceModel[]),
    currentProject(base, signal).catch(() => undefined),
  ]);
  let models = joinModels(Array.isArray(catalog) ? catalog : [], Array.isArray(workspace) ? workspace : []);
  if (project) {
    const rows = await get<WorkspaceModel[]>(`/v1/projects/${encodeURIComponent(project.id)}/models`).catch(() => undefined);
    if (Array.isArray(rows)) {
      const byName = new Map(rows.map((r) => [r.model_name, r]));
      models = models.map((m) => {
        const r = byName.get(m.name);
        return r ? { ...m, is_active: !!r.is_active, enabled: r.enabled ?? m.enabled, downloaded: r.downloaded ?? m.downloaded } : { ...m, is_active: false };
      });
    }
  }
  return { models, project };
}

/** One server-sent event. */
export interface SseEvent { event: string; data: Record<string, unknown> }

/** The complete events at the front of `buf`, and what's left of it. */
export function parseSse(buf: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  const parts = buf.replace(/\r\n/g, "\n").split("\n\n");
  const rest = parts.pop() ?? "";
  for (const part of parts) {
    let event = "message", data = "";
    for (const line of part.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) continue; // a keepalive comment
    try { events.push({ event, data: JSON.parse(data) }); } catch { events.push({ event, data: { message: data } }); }
  }
  return { events, rest };
}

/**
 * Download `name` onto the GPU box (POST /v1/init, a stream of progress
 * events), for `project` when given, which also enables it there. Resolves
 * when the stream ends; rejects on its error or cancelled event.
 */
export async function downloadModel(base: string, name: string, project: string | undefined, onEvent: (e: SseEvent) => void, signal?: AbortSignal, cloud = false): Promise<void> {
  const r = await fetch(`${base}/v1/init`, {
    method: "POST",
    headers: { accept: "text/event-stream", "content-type": "application/json" },
    // cloud: register a model that runs in the cloud; nothing is downloaded.
    body: JSON.stringify({ model_name: name, ...(project ? { project_id: project } : {}), ...(cloud ? { cloud: true } : {}) }),
    signal,
  });
  if (!r.ok || !r.body) {
    const text = (await r.text().catch(() => "")).slice(0, 200);
    let detail = text;
    try { detail = (JSON.parse(text) as { detail?: string }).detail ?? text; } catch { /* plain text */ }
    throw new Error(`download: ${r.status}${detail ? ` ${detail}` : ""}`);
  }
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    const { events, rest } = parseSse(buf);
    buf = rest;
    for (const e of events) {
      onEvent(e);
      if (e.event === "error" || e.data.status === "error") throw new Error(String(e.data.message ?? "download failed"));
      if (e.event === "cancelled" || e.data.status === "cancelled") throw new Error("cancelled");
    }
  }
}

/** Stop the agent's download of `name`; false when none was running. */
export async function cancelDownload(base: string, name: string): Promise<boolean> {
  const r = await fetch(`${base}/v1/downloads/${encodeURIComponent(name)}`, { method: "DELETE" });
  return r.ok;
}

/** Whether `m` must be downloaded before it can be used: a local copy not yet here. */
export const needsDownload = (m: Model) => !m.downloaded && m.type !== "remote" && m.local !== false;

/** A model's state in one word, and how to color its row. */
export function modelState(m: Model): { text: string; tone: "ok" | "info" | "dim" | "bad" } {
  if (m.is_active) return { text: "active", tone: "ok" };
  if (m.is_accessible === false) return { text: "locked", tone: "bad" };
  if (m.enabled === false) return { text: "disabled", tone: "dim" };
  if (m.downloaded) return { text: "downloaded", tone: "info" };
  if (m.type === "remote") return { text: "cloud", tone: "info" };
  return { text: "available", tone: "dim" };
}

const ACCESS: Record<string, string> = { free: "free", free_login: "free (login)", pro: "pro", internal: "internal" };

/**
 * A model's access, as the box's user sees it. tapetum is already logged in on
 * a paid box, so a login or pro model it can use is "included", not an upsell;
 * the catalog's own tier shows only when the agent says it is out of reach.
 */
export function access(m: Model): string {
  const level = m.access_level ?? "";
  if ((level === "pro" || level === "free_login") && m.is_accessible !== false) return "included";
  return ACCESS[level] ?? m.access_level ?? "-";
}

export function params(m: Model): string {
  if (m.param_size_b == null) return "-";
  const b = (v: number) => (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, ""));
  return `${m.param_size_estimated ? "~" : ""}${b(m.param_size_b)}B${m.active_param_size_b != null ? `/${b(m.active_param_size_b)}A` : ""}`;
}

export function ctx(n?: number | null): string {
  if (!n) return "-";
  return n >= 1024 ? `${Math.round(n / 1024)}K` : String(n);
}

export const MODEL_COLUMNS = ["NAME", "TYPE", "PARAMS", "CTX", "ACCESS", "STATE", "CAPABILITIES"];

/** A model's cells under MODEL_COLUMNS. */
export function modelRow(m: Model): string[] {
  const type = m.type === "remote" ? "cloud" : m.cloud ? "local+cloud" : "local";
  return [
    `${m.name}${m.recommended ? " *" : ""}`, // ASCII: ★ is two columns in some terminals
    type,
    params(m),
    ctx(m.n_ctx ?? m.context_length),
    access(m),
    modelState(m).text,
    (m.capabilities ?? []).join(",") || "-",
  ];
}

/** Rows whose any cell contains the filter (case ignored); `!x` inverts. */
export function filterRows<T>(items: T[], cells: (t: T) => string[], filter: string): T[] {
  const f = filter.trim().toLowerCase();
  if (!f) return items;
  const not = f.startsWith("!");
  const q = not ? f.slice(1) : f;
  return items.filter((t) => cells(t).some((c) => c.toLowerCase().includes(q)) !== not);
}

/**
 * Column widths for `rows` under `header` in `width` characters: each as wide
 * as its widest cell; the last column takes what's left (or is cut).
 */
export function columnWidths(header: string[], rows: string[][], width: number, gap = 2): number[] {
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fixed = w.slice(0, -1).reduce((a, b) => a + b + gap, 0);
  w[w.length - 1] = Math.max(0, width - fixed);
  // Too narrow: shrink the first (name) column, never below 12.
  if (fixed > width && w.length > 1) w[0] = Math.max(12, w[0] - (fixed - width));
  return w;
}

/** A row's cells laid out under `widths`. */
export function layoutRow(cells: string[], widths: number[], gap = 2): string {
  return cells
    .map((c, i) => {
      const w = widths[i] ?? 0;
      const t = c.length > w ? (w > 1 ? c.slice(0, w - 1) + "~" : c.slice(0, w)) : c;
      return i === cells.length - 1 ? t : t.padEnd(w);
    })
    .join(" ".repeat(gap));
}

/** Describe a model, kubectl-style: [key, value] pairs; "" key is a section break. */
export function describeModel(m: Model): [string, string][] {
  const yes = (v?: boolean | null) => (v == null ? "-" : v ? "yes" : "no");
  const st = modelState(m);
  const pairs: [string, string][] = [
    ["Name", m.name],
    ["Display Name", m.display_name || "-"],
    ["Model ID", m.model_id || "-"],
    ["State", st.text],
    ["", ""],
    ["Type", m.type === "remote" ? "remote (runs in the cloud)" : "local (runs on the GPU box)"],
    ["Cloud Variant", m.cloud_variant ? (m.cloud ? "yes" : "yes (not on your plan)") : "no"],
    ["Local Copy", yes(m.local)],
    ["Downloaded", yes(m.downloaded)],
    ["Active", yes(m.is_active)],
    ["Enabled", yes(m.enabled)],
    ["Recommended", yes(m.recommended)],
    ["", ""],
    ["Access", access(m)],
    ["Accessible", yes(m.is_accessible)],
    ["", ""],
    ["Parameters", m.param_size_b == null ? "-" : `${m.param_size_estimated ? "~" : ""}${m.param_size_b}B`],
    ["Active Params", m.active_param_size_b == null ? "- (dense)" : `${m.active_param_size_b}B (mixture of experts)`],
    ["Attention", m.attention ?? "-"],
    ["Context Length", m.context_length ? `${m.context_length.toLocaleString("en-US")} tokens` : "-"],
    ["Context Here", m.n_ctx ? `${m.n_ctx.toLocaleString("en-US")} tokens` : "-"],
    ["Size", m.size || "-"],
    ["Capabilities", (m.capabilities ?? []).join(", ") || "-"],
    ["Thinking", m.thinking == null ? "-" : m.thinking ? "on" : "off"],
    ["URL", m.url || "-"],
    ["SHA256", m.sha256 || "-"],
  ];
  if (m.description) pairs.push(["", ""], ["Description", m.description]);
  return pairs;
}

/**
 * Whether a log line is about the model: naming it, or from the model host
 * while it's the active model (the one the host serves).
 */
export function logMatchesModel(line: string, m: Pick<Model, "name" | "model_id" | "is_active">): boolean {
  if (m.is_active && /^\[model\]/.test(line)) return true;
  const l = line.toLowerCase();
  return [m.name, m.model_id].some((k) => !!k && k.length > 2 && l.includes(k.toLowerCase()));
}

/** A `:` command, as typed. */
export type Command =
  | { kind: "view"; view: "models" | "plans" | "logs" | "help" }
  | { kind: "run"; name: "up" | "stop" | "down" | "connect"; args: string[] }
  | { kind: "login" }
  | { kind: "signin" }
  | { kind: "model"; action: "use" | "download"; name?: string }
  | { kind: "skin"; name?: string }
  | { kind: "share"; off: boolean }
  | { kind: "newurl" }
  | { kind: "open"; open: boolean }
  | { kind: "quit"; force: boolean }
  | { kind: "unknown"; text: string };

const VIEWS: Record<string, "models" | "plans" | "logs" | "help"> = {
  models: "models", model: "models", mo: "models", m: "models",
  plans: "plans", plan: "plans", pl: "plans", gpu: "plans",
  logs: "logs", log: "logs", lo: "logs",
  help: "help", "?": "help", h: "help",
};
/** Every command name, for completion. */
export const COMMANDS = ["models", "plans", "logs", "help", "use", "download", "skin", "share", "unshare", "newurl", "open", "close", "up", "stop", "down", "connect", "login", "signin", "quit"];

export function parseCommand(text: string): Command | undefined {
  const [word = "", ...args] = text.trim().replace(/^:/, "").split(/\s+/).filter(Boolean);
  const w = word.toLowerCase();
  if (!w) return undefined;
  if (VIEWS[w]) return { kind: "view", view: VIEWS[w] };
  if (w === "up" || w === "stop" || w === "down") return { kind: "run", name: w, args };
  if (w === "connect" || w === "reconnect") return { kind: "run", name: "connect", args: [] };
  if (w === "login") return { kind: "login" };
  if (w === "signin" || w === "sign-in") return { kind: "signin" };
  if (w === "share") return { kind: "share", off: args[0] === "off" };
  if (w === "unshare") return { kind: "share", off: true };
  if (w === "newurl") return { kind: "newurl" };
  if (w === "open") return { kind: "open", open: args[0] !== "off" };
  if (w === "close") return { kind: "open", open: false };
  if (w === "skin" || w === "skins") return { kind: "skin", name: args[0] };
  if (w === "use" || w === "download" || w === "dl") return { kind: "model", action: w === "use" ? "use" : "download", name: args[0] };
  if (w === "q" || w === "quit" || w === "exit") return { kind: "quit", force: false };
  if (w === "q!" || w === "quit!") return { kind: "quit", force: true };
  return { kind: "unknown", text: word };
}

/** The first command that starts with what's typed, for a dim completion hint. */
export function completion(text: string): string {
  const t = text.trim().toLowerCase();
  if (!t || /\s/.test(text)) return "";
  const hit = COMMANDS.find((c) => c.startsWith(t));
  return hit && hit !== t ? hit.slice(t.length) : "";
}

/** A price as "$0.88"; the API sends them as strings ("0.88"). Empty when there is none. */
export function usd(v: unknown): string {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? `$${n.toFixed(2)}` : "";
}
