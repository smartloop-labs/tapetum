import assert from "node:assert/strict";
import { test } from "node:test";
import { frameDiff } from "./screen.js";

const SYNC = (s: string) => "\x1b[?2026h" + s + "\x1b[?2026l";

test("only the rows that changed are drawn, each at its own row", () => {
  assert.equal(frameDiff(["head", "logs 1", "crumbs"], ["head", "logs 2", "crumbs"], false),
    SYNC("\x1b[2;1H\x1b[2Klogs 2"));
});

test("nothing changed: nothing is written", () => {
  assert.equal(frameDiff(["a", "b"], ["a", "b"], false), "");
});

test("rows the new frame doesn't have are cleared", () => {
  assert.equal(frameDiff(["a", "b", "c"], ["a"], false), SYNC("\x1b[2;1H\x1b[2K\x1b[3;1H\x1b[2K"));
});

test("a full redraw (resize, ctrl-l) clears the screen and draws every row", () => {
  assert.equal(frameDiff(["a", "b"], ["a", "b"], true), SYNC("\x1b[2J\x1b[1;1H\x1b[2Ka\x1b[2;1H\x1b[2Kb"));
});
