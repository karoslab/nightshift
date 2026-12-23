// lib/route-guard.mjs — the shared fail-closed off-origin navigation guard.
//
// Both the LLM session (lib/session.mjs) and the deterministic sweep
// (lib/sweep.mjs) install this on context.route("**/*"). It lives in its own
// module because sweep already imports createIdMinter from session: having
// session import the guard from sweep would close a session<->sweep import
// cycle, so the shared piece moves here instead.
//
// A click on an external anchor has no goto-style guard (unlike executeAction's
// brain-driven goto), so without this the page actually lands on the foreign
// origin before anything notices. Abort main-frame navigations off-origin
// before they commit — "aborted" maps to net::ERR_ABORTED, which the
// request-failed oracle already treats as normal (ABORT_FAMILY_RE) so this
// never files a false nav-failure finding.
//
// Every failure mode is swallowed: an error thrown out of a Playwright route
// handler is unhandled and kills the process, which used to take the whole
// run down.
export function createOffOriginGuard(origin) {
  return (route) => {
    let abort = false;
    try {
      const request = route.request();
      if (request.isNavigationRequest() && isMainFrameRequest(request)) {
        let reqOrigin;
        try {
          reqOrigin = new URL(request.url()).origin;
        } catch {
          reqOrigin = null;
        }
        abort = reqOrigin !== origin;
      }
    } catch {
      abort = false; // unexpected: let the request through rather than crash
    }
    const done = abort ? route.abort("aborted") : route.continue();
    // The route can already be handled (page torn down mid-flight); a rejection
    // here would be unhandled too.
    return done && typeof done.catch === "function" ? done.catch(() => {}) : done;
  };
}

// request.frame() throws when the request was issued before its frame exists.
// With the frame unknowable, treat it as a main frame so the origin rule still
// applies — fail closed, never silently let an off-origin navigation through.
function isMainFrameRequest(request) {
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return true;
  }
}
