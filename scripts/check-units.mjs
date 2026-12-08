// Stops a server's deploy while an installed systemd unit differs from the repository's: the deploy cannot reinstall units
// (that needs root), and an old one may name files that have moved. Does nothing on a machine with no units installed.
import fs from "node:fs";
import path from "node:path";

const deploy = path.join(import.meta.dirname, "..", "deploy");
const installed = process.env.CLOTS_UNIT_DIR || "/etc/systemd/system";

const stale = fs.readdirSync(deploy).filter((name) => {
  if (!/\.(service|timer)$/.test(name)) return false;
  const unit = path.join(installed, name);
  return fs.existsSync(unit) && fs.readFileSync(unit, "utf8") !== fs.readFileSync(path.join(deploy, name), "utf8");
});

if (stale.length > 0) {
  console.error(`Out-of-date systemd units: ${stale.join(", ")}. No service was restarted.`);
  console.error(`On the server run: sudo ${path.join(deploy, "setup-pi.sh")}\nThen deploy again.`);
  process.exit(1);
}
