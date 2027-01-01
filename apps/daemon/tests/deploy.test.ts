import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOGIN_VOLUME } from "../src/agent/login-container.js";
import { ENGINE_MEMORY } from "../src/engine/container.js";
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";

const root = path.join(import.meta.dirname, "../../..");

describe("deploy and the example configuration", () => {
  it("the example configuration loads with the schema, and has ui.owner and askTimeoutMinutes but no discord or sendReview", () => {
    const json = JSON.parse(fs.readFileSync(path.join(root, "clots.config.example.json"), "utf8"));
    expect(json).not.toHaveProperty("discord");
    expect(json).not.toHaveProperty("sendReview");
    expect(json).not.toHaveProperty("choiceTimeoutMinutes");
    const env = new Proxy({}, { get: (_t, key) => (typeof key === "string" ? "value" : undefined) }) as Record<string, string>;
    const config = loadConfig(json, env);
    expect(config.ui.owner).toBe("you@example.com");
    expect(config.askTimeoutMinutes).toBe(10);
  });

  for (const script of ["deploy/update.sh", "deploy/setup-pi.sh", "deploy/backup.sh"]) {
    it(`${script} is valid bash`, () => {
      let bash: string | undefined;
      for (const candidate of ["bash", "C:/Program Files/Git/bin/bash.exe"]) {
        try {
          execFileSync(candidate, ["--version"], { stdio: "ignore" });
          bash = candidate;
          break;
        } catch {
          // Try the next.
        }
      }
      if (bash === undefined) return;
      expect(() => execFileSync(bash!, ["-n", path.join(root, script)], { stdio: "pipe" })).not.toThrow();
    });
  }

  it("the web service reads its own small environment and starts after the daemon, and the sudoers rule covers restarting it", () => {
    const unit = fs.readFileSync(path.join(root, "deploy/clots-web.service"), "utf8");
    expect(unit).toContain("After=clots.service");
    expect(unit).toContain("EnvironmentFile=/home/clots/clots/data/web.env");
    expect(unit).not.toContain("/.env");
    expect(fs.readFileSync(path.join(root, "deploy/clots-sudoers"), "utf8")).toContain("/usr/bin/systemctl restart clots-web");
  });

  it("every repository path the units and server scripts name exists", () => {
    const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
    const daemon = /--import tsx (\S+)/.exec(read("deploy/clots.service"))![1]!;
    const web = /WorkingDirectory=\/home\/clots\/clots\/(\S+)/.exec(read("deploy/clots-web.service"))![1]!;
    const images = [
      /docker build -t "\$IMAGE" --build-arg "BROWSER_REFRESH=\$week" (\S+)/.exec(read("deploy/update.sh"))![1]!,
      /docker build -t "\$2" ([^\s']+)/.exec(read("deploy/setup-pi.sh"))![1]!,
    ];
    for (const file of [daemon, `${web}/package.json`, ...images.map((dir) => `${dir}/Dockerfile`)]) {
      expect(fs.existsSync(path.join(root, file)), file).toBe(true);
    }
  });

  describe("the unit check", () => {
    const names = fs.readdirSync(path.join(root, "deploy")).filter((name) => /\.(service|timer)$/.test(name));

    // Stands in for systemctl, so the result never depends on this machine's systemd.
    const standIn = 'console.log(process.argv.at(-1) === process.env.UNLOADED ? "yes" : "no");';

    function withUnits(run: (dir: string, check: (env?: NodeJS.ProcessEnv) => ReturnType<typeof spawnSync>) => void) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-units-"));
      try {
        const systemctl = path.join(dir, "systemctl.cjs");
        fs.writeFileSync(systemctl, standIn);
        run(dir, (env) => spawnSync(process.execPath, [path.join(root, "scripts/check-units.mjs")], { env: { ...process.env, CLOTS_UNIT_DIR: dir, CLOTS_SYSTEMCTL: systemctl, ...env }, encoding: "utf8" }));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    const install = (dir: string) => names.forEach((name) => fs.copyFileSync(path.join(root, "deploy", name), path.join(dir, name)));

    it("passes with no units installed, and with all of them current", () => {
      withUnits((dir, check) => {
        expect(check().status).toBe(0);
        install(dir);
        expect(check().status).toBe(0);
      });
    });

    it("stops on an out-of-date unit and on one missing from a partial installation", () => {
      withUnits((dir, check) => {
        install(dir);
        fs.writeFileSync(path.join(dir, "clots-web.service"), "WorkingDirectory=/home/clots/clots/web\n");
        const stale = check();
        expect(stale.status).toBe(1);
        expect(stale.stderr).toContain("Missing or out-of-date systemd units: clots-web.service.");
        expect(stale.stderr).toContain("setup-pi.sh");
        fs.rmSync(path.join(dir, "clots-web.service"));
        expect(check().stderr).toContain("Missing or out-of-date systemd units: clots-web.service.");
      });
    });

    it("stops while systemd has not reloaded a unit, and setup-pi.sh reloads on every run", () => {
      withUnits((dir, check) => {
        install(dir);
        const unloaded = check({ UNLOADED: "clots.service" });
        expect(unloaded.status).toBe(1);
        expect(unloaded.stderr).toContain("systemd has not reloaded these units: clots.service.");
      });
      expect(fs.readFileSync(path.join(root, "deploy/setup-pi.sh"), "utf8")).toMatch(/^systemctl daemon-reload$/m);
    });

    it("stops when systemctl cannot be asked about installed units, and never asks with none installed", () => {
      withUnits((dir, check) => {
        const broken = { CLOTS_SYSTEMCTL: path.join(dir, "missing.cjs") };
        expect(check(broken).status).toBe(0);
        install(dir);
        const failed = check(broken);
        expect(failed.status).toBe(1);
        expect(failed.stderr).toContain("Could not ask systemctl");
        expect(failed.stderr).toContain("No service was restarted.");
      });
    });
  });

  it("the update script checks the units after the pull, and the web build it runs checks them too", () => {
    const script = fs.readFileSync(path.join(root, "deploy/update.sh"), "utf8");
    expect(script.indexOf("node scripts/check-units.mjs")).toBeGreaterThan(script.indexOf("git pull --ff-only"));
    expect(script.indexOf("node scripts/check-units.mjs")).toBeLessThan(script.indexOf("pnpm install --frozen-lockfile"));
    const scripts = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["web:build"]).toMatch(/^node scripts\/check-units\.mjs && /);
  });

  it("the update script builds the web app, writes web.env from the secret only, and publishes it on 8443", () => {
    const script = fs.readFileSync(path.join(root, "deploy/update.sh"), "utf8");
    expect(script).toContain("npm run web:build");
    expect(script).toContain("CLOTS_UI_SECRET=%s");
    expect(script).toContain("tailscale serve --bg --https=8443 http://127.0.0.1:3000");
    expect(script).not.toContain("cat .env");
  });

  it("both scripts build the engine's image whatever the configuration says, and preflight asks for its memory", () => {
    for (const script of ["deploy/update.sh", "deploy/setup-pi.sh"]) {
      const text = fs.readFileSync(path.join(root, script), "utf8");
      expect(text, script).toMatch(/docker build -t "\$(?:ENGINE_IMAGE|2)" -f apps\/daemon\/docker\/engine\/Dockerfile apps\/daemon/);
      expect(text, script).not.toContain("engineTest");
    }
    const preflight = fs.readFileSync(path.join(root, "scripts/preflight.mjs"), "utf8");
    expect(`${/engineMb = (\d+)/.exec(preflight)![1]}m`).toBe(ENGINE_MEMORY);
  });

  it("the backup holds nothing of the Claude sign-in: neither its volume nor a login of the engine's", () => {
    const script = fs.readFileSync(path.join(root, "deploy/backup.sh"), "utf8");
    const pick = new RegExp(/grep -E '(\^clot-[^']+)'/.exec(script)![1]!);
    expect(["clot-home-home", "clot-graphite-memory", LOGIN_VOLUME, "clots-engine-data"].filter((volume) => pick.test(volume))).toEqual(["clot-home-home", "clot-graphite-memory"]);
    expect(script.split("\n").filter((line) => line.includes("clots-claude") && !line.trim().startsWith("#"))).toEqual([]);
    // Of the engine only its database is taken, by the script that leaves the logins out.
    expect(script.match(/clots-engine[^\n]*> "\$work[^\n]*/g)!.every((line) => line.includes("/opt/clots/backup.mjs"))).toBe(true);
  });

  it("the backup covers each Clot's home and memory volumes", () => {
    expect(fs.readFileSync(path.join(root, "deploy/backup.sh"), "utf8")).toContain("grep -E '^clot-.*-(home|memory)$'");
  });

  it("the backup marks its copy of the database, never the live one, and the daemon that opens the copy holds project changes back", () => {
    const script = fs.readFileSync(path.join(root, "deploy/backup.sh"), "utf8");
    const mark = /^\s*sqlite3 "(\$work\/clots\.db)" "(INSERT [^"]+)"$/m.exec(script)!;
    expect(script.indexOf(mark[0])).toBeGreaterThan(script.indexOf(".backup '$work/clots.db'"));
    expect(script.match(/^\s*sqlite3 data\/clots\.db "(?!\.backup|SELECT)/m)).toBeNull();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-backup-")), "clots.db");
    const live = new Store(file);
    (live as unknown as { db: Database.Database }).db.prepare("INSERT INTO project_publications (improvement_id, revision, clot, repo_id, target, lane, phase, approved_at, updated_at) VALUES (1, 1, 'home', '101', 'main', 'batch', 'queued', 1, 1)").run();
    live.close();
    const copy = `${file}.copy`;
    fs.copyFileSync(file, copy);
    const db = new Database(copy);
    db.exec(mark[2]!);
    db.close();
    const [kept, restored] = [new Store(file), new Store(copy)];
    expect(kept.projects.get({ id: 1, revision: 1 })).toMatchObject({ phase: "queued" });
    expect(restored.projects.get({ id: 1, revision: 1 })).toMatchObject({ phase: "blocked", reason: "restored" });
    kept.close();
    restored.close();
  });

  it("the backup covers the taught skills", () => {
    expect(fs.readFileSync(path.join(root, "deploy/backup.sh"), "utf8")).toContain("data/skills");
  });

  it("the backup covers the uploaded icons", () => {
    expect(fs.readFileSync(path.join(root, "deploy/backup.sh"), "utf8")).toContain("data/icons");
  });

  it("the backup covers the Clapboards and the files Clots handed over, and not the image cache", () => {
    const script = fs.readFileSync(path.join(root, "deploy/backup.sh"), "utf8");
    expect(script).toContain("data/clapboards");
    expect(script).toContain("data/files");
    expect(script).not.toContain("img-cache");
  });
});
