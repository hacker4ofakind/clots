// Stops a server's deploy while systemd's units are not the repository's: the deploy cannot install or reload them (that
// needs root), and an old one may name files that have moved. Does nothing on a machine with no Clots unit installed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const deploy = path.join(import.meta.dirname, "..", "deploy");
const installed = process.env.CLOTS_UNIT_DIR || "/etc/systemd/system";
const units = fs.readdirSync(deploy).filter((name) => /\.(service|timer)$/.test(name));
const isInstalled = (name) => fs.existsSync(path.join(installed, name));

function stop(problem, names) {
  console.error(`${problem}: ${names.join(", ")}. No service was restarted.`);
  console.error(`On the server run: sudo ${path.join(deploy, "setup-pi.sh")}\nThen deploy again.`);
  process.exit(1);
}

// The tests name a Node script to stand in for systemctl.
const [systemctl, ...standIn] = process.env.CLOTS_SYSTEMCTL ? [process.execPath, process.env.CLOTS_SYSTEMCTL] : ["systemctl"];

// Matching files are not enough: until a daemon-reload, systemd starts what it loaded before.
function needsReload(name) {
  try {
    return execFileSync(systemctl, [...standIn, "show", "--property=NeedDaemonReload", "--value", name], { encoding: "utf8" }).trim() === "yes";
  } catch (error) {
    console.error(`Could not ask systemctl whether ${name} is reloaded: ${error.message}`);
    console.error("No service was restarted. Check that systemctl is on PATH and systemd is running, then deploy again.");
    process.exit(1);
  }
}

if (units.some(isInstalled)) {
  const stale = units.filter((name) => !isInstalled(name) || fs.readFileSync(path.join(installed, name), "utf8") !== fs.readFileSync(path.join(deploy, name), "utf8"));
  if (stale.length > 0) stop("Missing or out-of-date systemd units", stale);
  const unloaded = units.filter(needsReload);
  if (unloaded.length > 0) stop("systemd has not reloaded these units", unloaded);
}
