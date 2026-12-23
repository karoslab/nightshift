// tests/fixtures/listen.mjs — bind a test server without risking a hung suite.
//
// The tempting shape is resolve-only:
//
//   await new Promise((r) => server.listen(0, "127.0.0.1", r));
//
// but `listen` reports failure by emitting an 'error' EVENT, not by calling
// that callback. A refused bind — EADDRINUSE, EACCES on a privileged port,
// EPERM under a sandbox that denies network access — therefore leaves the
// promise pending forever. `node --test` applies no default per-test timeout,
// so the whole file hangs instead of failing, with no output to say why.
//
// listen() settles both ways: it resolves to the server's origin, or rejects
// with the bind error so the failure is visible and attributable.

export function listen(server, { host = "127.0.0.1", port = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(`http://${host}:${server.address().port}`);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}
