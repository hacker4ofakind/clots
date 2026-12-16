import { describe, expect, it } from "vitest";
import { SECCOMP_PROFILE, networkName, parseBrowserPorts, runArgs } from "../src/agent/container.js";

describe("the container's docker run arguments", () => {
  const args = runArgs({ name: "clot-graphite", image: "clots-clot:dev", workspace: "clot-graphite-work" });

  it("publish both browser ports on the host's loopback only, with host ports Docker picks", () => {
    const ports = args.flatMap((a, i) => (args[i - 1] === "-p" ? [a] : []));
    expect(ports).toEqual(["127.0.0.1::9223", "127.0.0.1::5901"]);
  });

  it("put the Clot on its own network and run with the Chromium seccomp profile", () => {
    expect(args).toEqual(expect.arrayContaining(["--network", networkName("clot-graphite")]));
    expect(networkName("clot-graphite")).toBe("clot-graphite-net");
    expect(args).toEqual(expect.arrayContaining(["--security-opt", `seccomp=${SECCOMP_PROFILE}`]));
  });

  it("keep the volumes and end with the image", () => {
    expect(args).toEqual(expect.arrayContaining(["-v", "clot-graphite-home:/home/clot", "-v", "clot-graphite-work:/workspace", "-v", "clot-graphite-memory:/var/lib/clots/memory"]));
    expect(args.at(-1)).toBe("clots-clot:dev");
  });
});

describe("browserPorts", () => {
  it("reads the IPv4 host ports and ignores the [::] lines", () => {
    const out = "5901/tcp -> 127.0.0.1:36805\n5901/tcp -> [::]:36805\n9223/tcp -> 127.0.0.1:36441\n9223/tcp -> [::]:36441\n";
    expect(parseBrowserPorts(out)).toEqual({ cdp: 36441, vnc: 36805 });
  });

  it("says the container needs recreating when the ports are not published", () => {
    expect(() => parseBrowserPorts("")).toThrow(/recreated/);
  });
});
