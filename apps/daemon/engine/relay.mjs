#!/usr/bin/env node
// What OpenCode's shell tool starts instead of a shell. The command it is given is not run here: the ticket in its environment
// names the one the daemon runs in the Clot's container, and this passes on its output and exit code.
import net from "node:net";

const socket = net.connect("/tmp/clots/relay.sock", () => socket.write(`${process.env.CLOTS_TICKET ?? ""}\n`));
let rest = "";
let code = 1;
const pass = (stream, data) => {
  if (stream.write(Buffer.from(data, "base64"))) return;
  socket.pause();
  stream.once("drain", () => socket.resume());
};
socket.setEncoding("utf8");
socket.on("data", (data) => {
  const lines = (rest + data).split("\n");
  rest = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.out) pass(process.stdout, message.out);
    if (message.err) pass(process.stderr, message.err);
    if (message.exit !== undefined) code = message.exit;
  }
});
socket.on("error", () => process.stderr.write("The command was not run: the engine could not reach the daemon.\n"));
socket.on("close", () => (process.exitCode = code));
