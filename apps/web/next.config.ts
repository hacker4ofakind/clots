import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { loadRootEnv } from "./root-env";

// The repository's `.env` (the daemon's) also holds the web app's own settings; only those keys are taken, and the environment wins.
loadRootEnv(path.join(__dirname, "..", "..", ".env"));

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // `next dev` otherwise writes `AGENTS.md` here whenever it detects a coding agent.
  agentRules: false,
  // `next dev` behind `tailscale serve` is reached on the tailnet host, whose dev resources (the HMR socket)
  // Next blocks by default, so the page never hydrates. Comma-separated hosts; development only.
  allowedDevOrigins: (process.env.CLOTS_UI_DEV_ORIGINS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  reactStrictMode: true,
  devIndicators: false,
  turbopack: {
    // The dependencies are hoisted to the workspace root.
    root: path.join(__dirname, "..", ".."),
    // Tailwind v4's Turbopack loader (what create-next-app sets up).
    rules: { "*.css": { loaders: [{ loader: "@tailwindcss/turbopack", options: { base: __dirname } }], as: "*.css" } },
  },
  outputFileTracingRoot: path.join(__dirname, "..", ".."),
  transpilePackages: ["@clots/ui-api-schemas", "@clots/claritee"],
  images: {
    // Service logos come from Composio.
    remotePatterns: [{ protocol: "https", hostname: "logos.composio.dev" }],
  },
};

// The e2e run (playwright.config.ts) sets `NEXT_DIST_DIR=.next-e2e`, so its dev server does not share `.next` with the one on
// port 3000. No other build folders. Only the dev server takes it: Turborepo saves and restores a build's `.next` only.
export default function config(phase: string): NextConfig {
  return { ...nextConfig, distDir: (phase === PHASE_DEVELOPMENT_SERVER && process.env.NEXT_DIST_DIR) || ".next" };
}
