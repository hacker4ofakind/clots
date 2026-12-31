// `next dev` compiles each route the first time it is asked for, and that takes long enough, on a CI runner and on a laptop alike, to outlast a test's 5 s waits.
// Ask for every page once before the suite starts, so no test is the one that pays for the compile. Best effort: a failure here only means the first test is slower.
const BASE = "http://localhost:3100";
const PATHS = ["/c/home", "/c/Truecast", "/c/home/warm-up", "/clots", "/waiting", "/new", "/settings/general", "/settings/models", "/settings/clots", "/settings/integrations", "/settings/schedule", "/settings/skills", "/e2e/claritee", "/offline", "/api/d/asks", "/api/d/clots"];

export default async function globalSetup(): Promise<void> {
  for (const path of PATHS) {
    try {
      await fetch(`${BASE}${path}`, { headers: { "tailscale-user-login": "owner@example.com" }, signal: AbortSignal.timeout(60_000) });
    } catch {
      // The test that needs the page will say what is wrong.
    }
  }
  // The fake daemon is reused between local runs: an interrupted one can have left a route failing.
  try {
    await fetch(`http://127.0.0.1:${Number(process.env.E2E_DAEMON_PORT ?? 8791) + 1}/fail`, { method: "POST", body: JSON.stringify({ clear: true }), signal: AbortSignal.timeout(5000) });
  } catch {
    // Nothing is failing if it is not there.
  }
}
