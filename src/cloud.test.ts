import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createProxy, withWorkspace } from "./cloud.js";

// A stand-in for the sandbox's gate: answers only the agent token, and
// streams its reply in pieces (as the agent's SSE does).
function fakeSandbox(): Promise<{ url: string; seen: { auth?: string; path?: string; body?: string }; close: () => void }> {
  const seen: { auth?: string; path?: string; body?: string } = {};
  const server = http.createServer((req, res) => {
    seen.auth = req.headers.authorization;
    seen.path = req.url;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.body = body;
      if (req.headers.authorization !== "Bearer tok") {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 20);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() }),
    ),
  );
}

async function viaProxy(previewUrl: string, init: RequestInit & { path: string }): Promise<Response & { close: () => void }> {
  const proxy = createProxy({ preview_url: previewUrl, agent_token: "tok" }, { localEngine: async () => null, say: () => {} });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const port = (proxy.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}${init.path}`, init);
  return Object.assign(res, { close: () => proxy.close() });
}

test("the proxy sends the agent token in place of Docent's and streams the answer back", async () => {
  const sb = await fakeSandbox();
  const res = await viaProxy(sb.url, {
    path: "/v1/chat?x=1",
    method: "POST",
    headers: { authorization: "Bearer docent-own", "content-type": "application/json" },
    body: JSON.stringify({ q: "hi" }),
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "data: one\n\ndata: two\n\n");
  assert.equal(sb.seen.auth, "Bearer tok");
  assert.equal(sb.seen.path, "/v1/chat?x=1");
  assert.equal(sb.seen.body, '{"q":"hi"}');
  res.close();
  sb.close();
});

test("an unreachable sandbox answers 502 with a hint", async () => {
  const res = await viaProxy("http://127.0.0.1:1", { path: "/health" });
  assert.equal(res.status, 502);
  assert.match(((await res.json()) as { detail: string }).detail, /t5m up/);
  res.close();
});

test("the proxy names itself and its sandbox on its own path, without forwarding", async () => {
  const proxy = createProxy({ preview_url: "https://38540-abc.example.test", agent_token: "slpsb_x" });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const { port } = proxy.address() as import("node:net").AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__tapetum/proxy`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { pid: process.pid, target: "38540-abc.example.test" });
  } finally {
    proxy.close();
  }
});

test("only tapetum's proxies and the local agent are stopped to free the port", async () => {
  const { replaceable } = await import("./cloud.js");
  assert.ok(replaceable("/usr/bin/node --require /x/tsx/preflight.cjs /home/u/warp/src/cloud.ts proxy"));
  assert.ok(replaceable("/home/u/.cargo/bin/docent agent start"));
  assert.ok(replaceable("/home/u/.smartloop/1.2.56/slp agent start --port 38540"));
  assert.ok(!replaceable("python3 -m http.server 38540"));
  assert.ok(!replaceable("/usr/sbin/nginx -g daemon off;"));
});

// ------------------------------------------------------------------ waking

function sandboxes(...statuses: string[]) {
  const calls = { get: 0, resume: 0 };
  const get = async () => {
    const status = statuses[Math.min(calls.get++, statuses.length - 1)];
    const up = status === "running";
    return {
      sandbox: { id: "sb1", status, preview_url: up ? "https://38540-sb1.example.test" : null, agent_token: up ? "tok2" : undefined, progress: null, error: null },
      box: null,
    };
  };
  return { calls, get };
}

test("a paused sandbox is resumed and waited for", async () => {
  const { wakeSandbox } = await import("./cloud.js");
  const sb = sandboxes("paused", "pending", "pending", "running");
  const said: string[] = [];
  const cloud = await wakeSandbox({
    get: sb.get,
    resume: async () => void sb.calls.resume++,
    stopped: () => false,
    say: (l) => said.push(l),
    pollMs: 1,
  });
  assert.deepEqual(cloud, { preview_url: "https://38540-sb1.example.test", agent_token: "tok2" });
  assert.equal(sb.calls.resume, 1);
  assert.deepEqual(said, ["your sandbox was paused: waking it", "your sandbox is awake"]);
});

test("a sandbox paused with tapetum stop, a running one and one out of credit are left as they are", async () => {
  const { wakeSandbox, ApiError } = await import("./cloud.js");

  // tapetum stop: not even asked about.
  let sb = sandboxes("paused");
  assert.equal(await wakeSandbox({ get: sb.get, resume: async () => void sb.calls.resume++, stopped: () => true }), null);
  assert.deepEqual(sb.calls, { get: 0, resume: 0 });

  // Running for the API and for the cloud: its 409 ends it.
  sb = sandboxes("running");
  const running = async () => {
    sb.calls.resume++;
    throw new ApiError(409, "The sandbox is running");
  };
  assert.equal(await wakeSandbox({ get: sb.get, resume: running, stopped: () => false }), null);
  assert.deepEqual(sb.calls, { get: 1, resume: 1 });

  // Out of credit: said, not retried here.
  sb = sandboxes("paused");
  const said: string[] = [];
  const broke = async () => {
    throw new ApiError(402, "Add at least $1 of credit to run a sandbox");
  };
  assert.equal(await wakeSandbox({ get: sb.get, resume: broke, stopped: () => false, say: (l) => said.push(l) }), null);
  assert.match(said[0], /can't be woken: Add at least \$1/);

  // None, or a failed one: nothing to wake.
  assert.equal(await wakeSandbox({ get: async () => null, resume: running, stopped: () => false }), null);
});

test("a sandbox that runs for the API but was paused underneath is woken", async () => {
  const { wakeSandbox } = await import("./cloud.js");
  const sb = sandboxes("running", "pending", "running");
  const said: string[] = [];
  const cloud = await wakeSandbox({ get: sb.get, resume: async () => void sb.calls.resume++, stopped: () => false, say: (l) => said.push(l), pollMs: 1 });
  assert.equal(cloud?.agent_token, "tok2");
  assert.equal(said[0], "your sandbox stopped answering: waking it");
});

test("the proxy wakes a sandbox that doesn't answer, on work and not on health checks, and follows it", async () => {
  const sb = await fakeSandbox();
  let wakes = 0;
  let woken: (() => void) | undefined;
  const proxy = createProxy(
    { preview_url: "http://127.0.0.1:1", agent_token: "tok" },
    {
      localEngine: async () => null,
      say: () => {},
      wakeEveryMs: 0,
      wake: () => {
        wakes++;
        return new Promise((r) => (woken = () => r({ preview_url: sb.url, agent_token: "tok" })));
      },
    },
  );
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  try {
    let r = await fetch(`${at}/health`);
    assert.equal(r.status, 502);
    assert.match(((await r.json()) as { detail: string }).detail, /t5m up/);
    assert.equal(wakes, 0);

    r = await fetch(`${at}/v1/models`);
    assert.equal(r.status, 502);
    assert.match(((await r.json()) as { detail: string }).detail, /being woken/);
    await fetch(`${at}/v1/models`); // one wake at a time
    assert.equal(wakes, 1);

    woken!();
    await new Promise((res) => setTimeout(res, 10));
    r = await fetch(`${at}/v1/models`);
    assert.equal(r.status, 200);
    assert.equal(sb.seen.path, "/v1/models");
    assert.equal(wakes, 1);
  } finally {
    proxy.close();
    sb.close();
  }
});

test("-w names the workspace on the sandbox routes only", () => {
  assert.equal(withWorkspace("/v1/sandbox", "research"), "/v1/sandbox?workspace=research");
  assert.equal(withWorkspace("/v1/sandbox/telemetry?lines=200", "my ws"), "/v1/sandbox/telemetry?lines=200&workspace=my%20ws");
  assert.equal(withWorkspace("/v1/sandbox/conversation?session=s&dir=d", "a"), "/v1/sandbox/conversation?session=s&dir=d&workspace=a");
  // Without one, the API's default.
  assert.equal(withWorkspace("/v1/sandbox", ""), "/v1/sandbox");
  // Not the account's routes, nor the plan list.
  assert.equal(withWorkspace("/v1/workspaces", "a"), "/v1/workspaces");
  assert.equal(withWorkspace("/v1/sandbox/plans", "a"), "/v1/sandbox/plans");
  assert.equal(withWorkspace("/v1/sandboxes", "a"), "/v1/sandboxes");
});
