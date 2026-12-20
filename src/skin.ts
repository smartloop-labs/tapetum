/**
 * Skins: the dashboard's colors from a manifest, as k9s has its skins.
 *
 * A skin is a YAML (or JSON) file laid out like k9s's (see skins/default.yaml,
 * which lists every key). Colors are names (dodgerblue, orange: the W3C
 * names), hex (#ff8800 or #f80), or `default` for the terminal's own color.
 * Keys a skin leaves out keep the default skin's colors.
 *
 * Where a skin is found, by name: ~/.config/tapetum/skins/<name>.yaml (.yml,
 * .json), then the skins tapetum ships. TAPETUM_SKIN names one (or gives a
 * path); else the one `:skin` saved; else ~/.config/tapetum/skin.yaml; else
 * the default.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type RGB = [number, number, number];
/** A role's color; undefined: the terminal's default. */
export type Color = RGB | undefined;

/** Every role a skin colors, with its place in the manifest. */
export const ROLES = {
  logo: "t5m.logoColor",
  logoMid: "t5m.logoMidColor",
  logoEnd: "t5m.logoEndColor",
  logoShadow: "t5m.logoShadowColor",
  label: "t5m.info.labelColor",
  value: "t5m.info.valueColor",
  menuKey: "t5m.menu.keyColor",
  menuNumKey: "t5m.menu.numKeyColor",
  menuDesc: "t5m.menu.descColor",
  border: "t5m.frame.borderColor",
  title: "t5m.frame.title.fgColor",
  scope: "t5m.frame.title.scopeColor",
  counter: "t5m.frame.title.counterColor",
  filter: "t5m.frame.title.filterColor",
  crumbFg: "t5m.frame.crumbs.fgColor",
  crumbBg: "t5m.frame.crumbs.bgColor",
  crumbActiveBg: "t5m.frame.crumbs.activeColor",
  flash: "t5m.frame.status.flashColor",
  promptCommand: "t5m.frame.prompt.commandColor",
  promptFilter: "t5m.frame.prompt.filterColor",
  dialogBorder: "t5m.dialog.borderColor",
  dangerFg: "t5m.dialog.buttonFgColor",
  dangerBg: "t5m.dialog.buttonDangerBgColor",
  cancelBg: "t5m.dialog.buttonBgColor",
  ok: "t5m.status.okColor",
  warn: "t5m.status.warnColor",
  bad: "t5m.status.errorColor",
  off: "t5m.status.offColor",
  accent: "t5m.status.accentColor",
  header: "t5m.views.table.headerColor",
  rowOk: "t5m.views.table.activeColor",
  rowInfo: "t5m.views.table.fgColor",
  rowDim: "t5m.views.table.dimColor",
  rowBad: "t5m.views.table.errorColor",
  cursorFg: "t5m.views.table.cursorFgColor",
  cursorBg: "t5m.views.table.cursorBgColor",
  describeKey: "t5m.views.describe.keyColor",
  describeValue: "t5m.views.describe.valueColor",
  logAgent: "t5m.views.logs.agentColor",
  logModel: "t5m.views.logs.modelColor",
  logTunnel: "t5m.views.logs.tunnelColor",
  logGate: "t5m.views.logs.gateColor",
  logSetup: "t5m.views.logs.setupColor",
  logTapetum: "t5m.views.logs.tapetumColor",
  logSandbox: "t5m.views.logs.sandboxColor",
  logBox: "t5m.views.logs.boxColor",
  logModels: "t5m.views.logs.modelsColor",
  logCommand: "t5m.views.logs.commandColor",
  logError: "t5m.views.logs.errorColor",
} as const;
export type Role = keyof typeof ROLES;
export type Skin = Record<Role, Color> & { name: string };

/**
 * The default skin: GitHub Dark, Primer's dark colors (skins/default.yaml).
 * Others ship beside it: catppuccin (Mocha), jade (Osaka Jade), pastel,
 * k9s, light and mono; t in the dashboard cycles them.
 */
const DEFAULTS: Record<Role, string> = {
  logo: "#58a6ff", logoMid: "#bc8cff", logoEnd: "#f778ba", logoShadow: "#484f58", label: "#79c0ff",
  value: "#e6edf3", menuKey: "#58a6ff", menuNumKey: "#d2a8ff", menuDesc: "#8b949e",
  border: "#3d444d", title: "#58a6ff", scope: "#d2a8ff", counter: "#ffa657", filter: "#7ee787",
  crumbFg: "#0d1117", crumbBg: "#58a6ff", crumbActiveBg: "#3fb950", flash: "#ffa657",
  promptCommand: "#79c0ff", promptFilter: "#7ee787", dialogBorder: "#f85149", dangerFg: "#ffffff",
  dangerBg: "#da3633", cancelBg: "#484f58", ok: "#3fb950", warn: "#d29922", bad: "#f85149",
  off: "#6e7681", accent: "#79c0ff", header: "#e6edf3", rowOk: "#3fb950", rowInfo: "#c9d1d9",
  rowDim: "#6e7681", rowBad: "#f85149", cursorFg: "#ffffff", cursorBg: "#1f6feb",
  describeKey: "#79c0ff", describeValue: "#e6edf3", logAgent: "#3fb950", logModel: "#d2a8ff",
  logTunnel: "#79c0ff", logGate: "#8b949e", logSetup: "#8b949e", logTapetum: "#f778ba",
  logSandbox: "#79c0ff", logBox: "#d2a8ff", logModels: "#ffa657", logCommand: "#d29922",
  logError: "#f85149",
};

/** W3C color names (as k9s takes them). */
const NAMES: Record<string, string> = {
  black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff", yellow: "ffff00",
  aqua: "00ffff", cyan: "00ffff", fuchsia: "ff00ff", magenta: "ff00ff", gray: "808080", grey: "808080",
  silver: "c0c0c0", maroon: "800000", olive: "808000", lime: "00ff00", navy: "000080", purple: "800080", teal: "008080",
  orange: "ffa500", darkorange: "ff8c00", orangered: "ff4500", tomato: "ff6347", coral: "ff7f50", salmon: "fa8072",
  gold: "ffd700", khaki: "f0e68c", papayawhip: "ffefd5", moccasin: "ffe4b5", wheat: "f5deb3", beige: "f5f5dc",
  ivory: "fffff0", linen: "faf0e6", snow: "fffafa", whitesmoke: "f5f5f5", gainsboro: "dcdcdc", lightgray: "d3d3d3",
  darkgray: "a9a9a9", dimgray: "696969", slategray: "708090", lightslategray: "778899", darkslategray: "2f4f4f",
  dodgerblue: "1e90ff", deepskyblue: "00bfff", skyblue: "87ceeb", lightskyblue: "87cefa", steelblue: "4682b4",
  lightsteelblue: "b0c4de", royalblue: "4169e1", cornflowerblue: "6495ed", cadetblue: "5f9ea0", powderblue: "b0e0e6",
  lightblue: "add8e6", midnightblue: "191970", darkblue: "00008b", mediumblue: "0000cd", slateblue: "6a5acd",
  turquoise: "40e0d0", darkturquoise: "00ced1", mediumturquoise: "48d1cc", aquamarine: "7fffd4", lightcyan: "e0ffff",
  seagreen: "2e8b57", mediumseagreen: "3cb371", lightseagreen: "20b2aa", darkseagreen: "8fbc8f", springgreen: "00ff7f",
  limegreen: "32cd32", lawngreen: "7cfc00", chartreuse: "7fff00", greenyellow: "adff2f", yellowgreen: "9acd32",
  palegreen: "98fb98", lightgreen: "90ee90", forestgreen: "228b22", darkgreen: "006400", olivedrab: "6b8e23",
  violet: "ee82ee", orchid: "da70d6", plum: "dda0dd", mediumpurple: "9370db", blueviolet: "8a2be2", darkviolet: "9400d3",
  mediumorchid: "ba55d3", indigo: "4b0082", hotpink: "ff69b4", deeppink: "ff1493", pink: "ffc0cb", lightpink: "ffb6c1",
  crimson: "dc143c", firebrick: "b22222", indianred: "cd5c5c", lightcoral: "f08080", darkred: "8b0000",
  chocolate: "d2691e", sienna: "a0522d", peru: "cd853f", tan: "d2b48c", burlywood: "deb887", goldenrod: "daa520",
  darkgoldenrod: "b8860b", lightyellow: "ffffe0", lemonchiffon: "fffacd", lavender: "e6e6fa", thistle: "d8bfd8",
};

/** A color as a skin writes it; undefined for `default`; throws on one it doesn't know. */
export function parseColor(v: string): Color {
  const s = v.trim().toLowerCase();
  if (s === "default" || s === "") return undefined;
  const hex = NAMES[s] ?? (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(s) ? s.slice(1) : undefined);
  if (!hex) throw new Error(`unknown color '${v}' (a W3C name, #rrggbb or default)`);
  const full = hex.length === 3 ? [...hex].map((x) => x + x).join("") : hex;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as RGB;
}

/**
 * The YAML a skin needs: nested maps of `key: value` by indentation,
 * comments, quoted values. (Not lists, anchors or flow style.)
 */
export function parseYaml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: { indent: number; map: Record<string, unknown> }[] = [{ indent: -1, map: root }];
  text.split(/\r?\n/).forEach((raw, n) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (!line.trim() || line.trim() === "---") return;
    const indent = line.length - line.trimStart().length;
    const m = /^([^:]+?)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) throw new Error(`line ${n + 1}: expected 'key: value'`);
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].map;
    const key = m[1].replace(/^["']|["']$/g, "");
    const value = m[2].trim();
    if (!value) {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, map: child });
    } else parent[key] = value.replace(/^"(.*)"$|^'(.*)'$/, "$1$2");
  });
  return root;
}

/**
 * A skin from a manifest (YAML or JSON text) over the default: the skin, and
 * the keys it has that no role reads (likely typos).
 */
export function skinFrom(text: string, name: string): { skin: Skin; unknown: string[] } {
  const doc = text.trimStart().startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : parseYaml(text);
  const skin = defaultSkin();
  skin.name = name;
  const used = new Set<string>();
  const at = (path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), doc);
  for (const [role, path] of Object.entries(ROLES) as [Role, string][]) {
    const v = at(path);
    if (v === undefined) continue;
    used.add(path);
    try { skin[role] = parseColor(String(v)); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
  }
  const unknown: string[] = [];
  const walk = (o: Record<string, unknown>, pre: string) => {
    for (const [k, v] of Object.entries(o)) {
      const p = pre ? `${pre}.${k}` : k;
      if (v && typeof v === "object") walk(v as Record<string, unknown>, p);
      else if (!used.has(p)) unknown.push(p);
    }
  };
  walk(doc, "");
  return { skin, unknown };
}

export function defaultSkin(): Skin {
  const s = { name: "default" } as Skin;
  for (const [role, v] of Object.entries(DEFAULTS) as [Role, string][]) s[role] = parseColor(v);
  return s;
}

const CONFIG = join(homedir(), ".config", "tapetum");
const USER_SKINS = join(CONFIG, "skins");
const UI_FILE = join(CONFIG, "ui.json");
const EXT = [".yaml", ".yml", ".json"];

/** The file of the skin `name` (or a path), in the user's skins and then `shipped`. */
export function findSkin(name: string, shipped: string): string | undefined {
  if (/[/\\]/.test(name) || EXT.some((e) => name.endsWith(e))) return existsSync(name) ? name : undefined;
  for (const dir of [USER_SKINS, shipped]) for (const e of EXT) {
    const f = join(dir, name + e);
    if (existsSync(f)) return f;
  }
  return undefined;
}

/** Every skin by name, the user's and the shipped ones. */
export function listSkins(shipped: string): string[] {
  const names = new Set<string>(["default"]);
  for (const dir of [USER_SKINS, shipped]) {
    try { for (const f of readdirSync(dir)) if (EXT.some((e) => f.endsWith(e))) names.add(basename(f).replace(/\.(ya?ml|json)$/, "")); } catch { /* no folder */ }
  }
  return [...names].sort();
}

/** Which skin to start with: TAPETUM_SKIN, then the saved one, then skin.yaml. */
export function chosenSkin(): string | undefined {
  if (process.env.TAPETUM_SKIN) return process.env.TAPETUM_SKIN;
  try {
    const saved = (JSON.parse(readFileSync(UI_FILE, "utf8")) as { skin?: string }).skin;
    if (saved) return saved;
  } catch { /* none saved */ }
  for (const e of EXT) if (existsSync(join(CONFIG, "skin" + e))) return join(CONFIG, "skin" + e);
  return undefined;
}

/** The skins `t` cycles through, in order: the default, the featured ones, then the rest. */
export const FEATURED = ["default", "catppuccin", "jade"];

/** The skin after `current` in the cycle, round to the start. */
export function nextSkin(current: string, all: string[]): string {
  const order = [...FEATURED.filter((n) => all.includes(n) || n === "default"), ...all.filter((n) => !FEATURED.includes(n))];
  return order[(order.indexOf(current) + 1) % order.length] ?? "default";
}

/** Remember `name` for the next start (what :skin does). */
export function saveSkinChoice(name: string): void {
  let ui: Record<string, unknown> = {};
  try { ui = JSON.parse(readFileSync(UI_FILE, "utf8")); } catch { /* new */ }
  ui.skin = name;
  mkdirSync(CONFIG, { recursive: true });
  writeFileSync(UI_FILE, JSON.stringify(ui, null, 2) + "\n");
}

/** Load the skin `name`: the skin, its file (to watch), and keys it has that nothing reads. */
export function loadSkin(name: string | undefined, shipped: string): { skin: Skin; file?: string; unknown: string[] } {
  if (!name || name === "default") return { skin: defaultSkin(), unknown: [] };
  const file = findSkin(name, shipped);
  if (!file) throw new Error(`no skin '${name}' (in ${USER_SKINS} or the shipped skins)`);
  const label = basename(file).replace(/\.(ya?ml|json)$/, "");
  return { ...skinFrom(readFileSync(file, "utf8"), label === "skin" ? "custom" : label), file };
}
