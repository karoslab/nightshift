// tests/listen.test.mjs — the test-server bind helper must FAIL a refused
// bind, never hang on it.
//
// Every hermetic test in this suite stands up a node:http server on an
// ephemeral port. The old shape resolved only on success:
//
//   await new Promise((r) => server.listen(0, "127.0.0.1", r));
//
// `listen` reports failure by emitting an 'error' EVENT rather than invoking
// that callback, so a refused bind left the promise pending forever. In a
// `before()` hook — where most of these servers start — that stalls the hook
// itself, and since `node --test` applies no default per-test timeout the file
// hung with no output at all instead of failing.
//
// The rejection tests carry an explicit `timeout` so a regression to the
// resolve-only shape fails in seconds and names itself. The last test proves
// the end-to-end property in a child process: a refused bind in a `before()`
// hook now makes `node --test` exit non-zero rather than hang forever.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { listen } from "./fixtures/listen.mjs";

const BIND_TIMEOUT_MS = 2000;
const CHILD_BUDGET_MS = 15000;

const makeServer = () => http.createServer((req, res) => res.end("ok"));
const close = (server) =>
  new Promise((r) => (server.listening ? server.close(r) : r()));

// Registered on the test context so cleanup still runs when a test FAILS —
// a leaked listening handle would keep the runner alive and turn a clean
// failure back into a hang.
const closeAfter = (t, server) => t.after(() => close(server));

test("resolves to an origin that actually serves", async (t) => {
  const server = makeServer();
  closeAfter(t, server);

  const origin = await listen(server);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(origin, `http://127.0.0.1:${server.address().port}`);

  const res = await fetch(origin);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
});

test(
  "rejects with EADDRINUSE when the port is already bound",
  { timeout: BIND_TIMEOUT_MS },
  async (t) => {
    const held = makeServer();
    const taken = makeServer();
    closeAfter(t, held);
    closeAfter(t, taken);

    await listen(held);
    await assert.rejects(
      listen(taken, { port: held.address().port }),
      (err) => {
        assert.equal(err.code, "EADDRINUSE");
        return true;
      },
      "a bind onto an occupied port must reject, not hang",
    );
  },
);

// Mirrors the sandbox case: a bind the OS refuses outright (EACCES on a
// privileged port; EPERM when a sandbox denies network access).
test(
  "rejects when the OS refuses the bind outright",
  { timeout: BIND_TIMEOUT_MS, skip: process.getuid?.() === 0 ? "runs as root" : false },
  async (t) => {
    const server = makeServer();
    closeAfter(t, server);

    await assert.rejects(
      listen(server, { port: 1 }),
      (err) => {
        assert.ok(
          ["EACCES", "EPERM"].includes(err.code),
          `expected EACCES/EPERM, got ${err.code}`,
        );
        return true;
      },
      "a refused bind must reject, not hang",
    );
  },
);

// Locks in WHY the helper exists: the resolve-only shape genuinely never
// settles on a failed bind. Raced against a timer so the demonstration can
// never itself hang the suite.
test(
  "regression: the resolve-only shape never settles on a failed bind",
  { timeout: BIND_TIMEOUT_MS, skip: process.getuid?.() === 0 ? "runs as root" : false },
  async (t) => {
    const server = makeServer();
    closeAfter(t, server);
    // Only so the demonstration's failed bind does not surface as an uncaught
    // 'error' — it settles nothing.
    server.on("error", () => {});

    const resolveOnly = new Promise((r) => server.listen(1, "127.0.0.1", r));
    let timer;
    const pending = new Promise((r) => {
      timer = setTimeout(() => r("still-pending"), 250);
    });
    t.after(() => clearTimeout(timer));

    assert.equal(
      await Promise.race([resolveOnly.then(() => "settled"), pending]),
      "still-pending",
      "resolve-only listen settled on a failed bind — the hang would not reproduce",
    );
  },
);

// The end-to-end property, in a child process because an in-process version of
// the pre-fix behaviour would hang this very file: a refused bind inside a
// `before()` hook must terminate the run with a non-zero exit.
test(
  "a refused bind in before() exits node --test non-zero instead of hanging",
  { timeout: CHILD_BUDGET_MS + 10000, skip: process.getuid?.() === 0 ? "runs as root" : false },
  async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ns-listen-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const helper = pathToFileURL(
      path.join(import.meta.dirname, "fixtures", "listen.mjs"),
    ).href;
    const file = path.join(dir, "refused-bind.test.mjs");
    await fs.writeFile(
      file,
      [
        `import { test, before } from "node:test";`,
        `import http from "node:http";`,
        `import { listen } from ${JSON.stringify(helper)};`,
        ``,
        `before(async () => {`,
        `  const server = http.createServer((req, res) => res.end("ok"));`,
        `  await listen(server, { port: 1 });`,
        `});`,
        ``,
        `test("never reached", () => {});`,
        ``,
      ].join("\n"),
    );

    const { code, signal, timedOut } = await runNodeTest(file, CHILD_BUDGET_MS);
    assert.equal(
      timedOut,
      false,
      `node --test still running after ${CHILD_BUDGET_MS}ms (signal=${signal}) — the refused bind hung the run`,
    );
    assert.notEqual(code, 0, "a refused bind must fail the run, not pass it");
  },
);

function runNodeTest(file, budgetMs) {
  return new Promise((resolve) => {
    // NODE_TEST_CONTEXT is set in every process the runner owns, and this test
    // is one of them. Inheriting it would make the child report to us as a
    // managed subtest and exit 0 regardless of its result, so drop it.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;

    const child = spawn(process.execPath, ["--test", file], {
      stdio: "ignore",
      env,
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, signal: "SIGKILL", timedOut: true });
    }, budgetMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut: false });
    });
  });
}
