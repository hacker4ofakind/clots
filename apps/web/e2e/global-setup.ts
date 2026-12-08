// `next dev` compiles each route the first time it is asked for, and on a CI runner that takes long enough to outlast a test's 5 s waits.
// Ask for every page once before the suite starts, so no test is the one that pays for the compile. Best effort: a failure here only means the first test is slower.
const BASE = "http://localhost:3100";
const PATHS = ["/c/home", "/c/Truecast", "/c/home/warm-up", "/clots", "/waiting", "/new", "/settings/general", "/settings/clots", "/settings/integrations", "/settings/schedule", "/settings/skills", "/e2e/claritee", "/offline", "/api/d/asks", "/api/d/clots"];

export default async function globalSetup(): Promise<void> {
  if (!process.env.CI) return;
  for (const path of PATHS) {
    try {
      await fetch(`${BASE}${path}`, { headers: { "tailscale-user-login": "owner@example.com" }, signal: AbortSignal.timeout(60_000) });
    } catch {
      // The test that needs the page will say what is wrong.
    }
  }
}
