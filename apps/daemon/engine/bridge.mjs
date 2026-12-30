// Joins the daemon's `docker exec -i` to the plugin's socket. It reads nothing of what passes.
import net from "node:net";

const socket = net.connect(process.env.CLOTS_BRIDGE_SOCKET ?? "/tmp/clots/bridge.sock");
const over = (code) => () => process.exit(code);
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("error", over(1)).on("close", over(0));
process.stdin.on("end", over(0)).on("error", over(1));
process.stdout.on("error", over(1));
