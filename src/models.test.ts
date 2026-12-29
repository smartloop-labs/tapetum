import assert from "node:assert/strict";
import { test } from "node:test";
import {
  columnWidths, completion, describeModel, filterRows, joinModels, layoutRow, logMatchesModel,
  access, modelRow, modelState, params, parseCommand, usd, type Model,
} from "./models.js";

const qwen: Model = {
  name: "qwen3-27b", model_id: "Qwen/Qwen3-27B-GGUF", type: "local", access_level: "free",
  is_accessible: true, enabled: true, capabilities: ["reasoning", "vision"], param_size_b: 27,
  context_length: 131072, n_ctx: 32768, recommended: true,
};

test("the catalog is joined with the workspace's downloaded and active state", () => {
  const out = joinModels([qwen, { name: "gpt-x", model_id: "", type: "remote" }], [
    { model_name: "qwen3-27b", downloaded: true, is_active: true, enabled: true },
    { model_name: "old-model", downloaded: true, is_active: false },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].is_active, true);
  assert.equal(out[0].downloaded, true);
  assert.equal(out[1].downloaded, undefined);
  assert.equal(out[2].name, "old-model"); // only in the workspace: still listed
});

test("a model's state and row", () => {
  assert.deepEqual(modelState({ ...qwen, is_active: true }), { text: "active", tone: "ok" });
  assert.equal(modelState({ ...qwen, is_accessible: false }).text, "locked");
  assert.equal(modelState({ ...qwen, enabled: false }).text, "disabled");
  assert.equal(modelState({ ...qwen, type: "remote" }).text, "cloud");
  assert.deepEqual(modelRow(qwen), ["qwen3-27b *", "local", "27B", "32K", "free", "available", "reasoning,vision"]);
  assert.equal(params({ ...qwen, param_size_b: 30, active_param_size_b: 3, param_size_estimated: true }), "~30B/3A");
  assert.equal(params({ ...qwen, param_size_b: 1.5 }), "1.5B");
});

test("a paid box's pro and login models are included, not upsold", () => {
  const cloud: Model = { ...qwen, type: "remote", access_level: "pro" };
  assert.equal(access(cloud), "included");
  assert.equal(access({ ...cloud, access_level: "free_login" }), "included");
  assert.equal(access({ ...cloud, is_accessible: false }), "pro"); // out of reach: name the tier
  assert.equal(access(qwen), "free");
  assert.equal(modelRow(cloud)[4], "included");
});

test("filter matches any cell, case ignored; ! inverts", () => {
  const rows = [["Alpha", "x"], ["beta", "y"], ["gamma", "ALP"]];
  assert.deepEqual(filterRows(rows, (r) => r, "alp"), [rows[0], rows[2]]);
  assert.deepEqual(filterRows(rows, (r) => r, "!alp"), [rows[1]]);
  assert.deepEqual(filterRows(rows, (r) => r, " "), rows);
});

test("columns fit the width; the last takes the rest; long cells are cut", () => {
  const w = columnWidths(["NAME", "X"], [["abcdef", "1"]], 20);
  assert.deepEqual(w, [6, 12]);
  assert.equal(layoutRow(["abcdefgh", "1"], [5, 3]), "abcd~  1");
});

test("describe lists every field, the description last", () => {
  const d = describeModel({ ...qwen, description: "A model." });
  assert.deepEqual(d[0], ["Name", "qwen3-27b"]);
  assert.ok(d.some(([k, v]) => k === "Context Here" && v === "32,768 tokens"));
  assert.deepEqual(d.at(-1), ["Description", "A model."]);
});

test("a model's logs: any line naming it, and the model host's when it's active", () => {
  assert.ok(logMatchesModel("[model] loading weights", { ...qwen, is_active: true }));
  assert.ok(!logMatchesModel("[model] loading weights", qwen));
  assert.ok(logMatchesModel("[agent] switched to QWEN3-27B", qwen));
  assert.ok(!logMatchesModel("[agent] GET /v1/chat 200", qwen));
});

test(": commands", () => {
  assert.deepEqual(parseCommand("mo"), { kind: "view", view: "models" });
  assert.deepEqual(parseCommand(":plans"), { kind: "view", view: "plans" });
  assert.deepEqual(parseCommand("up l4"), { kind: "run", name: "up", args: ["l4"] });
  assert.deepEqual(parseCommand("q!"), { kind: "quit", force: true });
  assert.deepEqual(parseCommand("use qwen3-27b"), { kind: "model", action: "use", name: "qwen3-27b" });
  assert.deepEqual(parseCommand("share"), { kind: "share", off: false });
  assert.deepEqual(parseCommand("unshare"), { kind: "share", off: true });
  assert.deepEqual(parseCommand("newurl"), { kind: "newurl" });
  assert.deepEqual(parseCommand("open"), { kind: "open", open: true });
  assert.deepEqual(parseCommand("open off"), { kind: "open", open: false });
  assert.deepEqual(parseCommand("close"), { kind: "open", open: false });
  assert.deepEqual(parseCommand("skin mono"), { kind: "skin", name: "mono" });
  assert.deepEqual(parseCommand("dl"), { kind: "model", action: "download", name: undefined });
  assert.deepEqual(parseCommand("nope"), { kind: "unknown", text: "nope" });
  assert.equal(parseCommand("  "), undefined);
  assert.equal(completion("mod"), "els");
  assert.equal(completion("models"), "");
  assert.equal(completion("up l"), "");
});

test("server-sent events: complete ones parsed, keepalives skipped, the rest kept", async () => {
  const { parseSse } = await import("./models.js");
  const { events, rest } = parseSse('event: progress\ndata: {"status":"downloading","percent":4.5}\n\n: keepalive\n\nevent: complete\ndata: {"status":"comp');
  assert.deepEqual(events, [{ event: "progress", data: { status: "downloading", percent: 4.5 } }]);
  assert.equal(rest, 'event: complete\ndata: {"status":"comp');
});

test("usd: prices as the API sends them, strings or numbers", () => {
  assert.equal(usd("0.88"), "$0.88");
  assert.equal(usd(4.44), "$4.44");
  for (const none of ["", "soon", null, undefined]) assert.equal(usd(none), "");
});
