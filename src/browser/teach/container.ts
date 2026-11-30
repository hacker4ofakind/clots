/** What Teach keeps in a Clot's container, under `~/teach/<id>/`: `recording/` (the steps and the crops) and `skill/` (what the Teach worker writes). */
export interface TeachContainer {
  writeRecording(clot: string, id: string, files: Map<string, Buffer>): Promise<void>;
  /** The files of the skill folder, or why it could not be read. */
  readSkill(clot: string, id: string): Promise<{ files: Map<string, Buffer> } | { problem: string }>;
  remove(clot: string, id: string): Promise<void>;
}

/** The folder in the container, for the worker's brief. */
export const teachDir = (id: string): string => `~/teach/${id}`;

const ID = /^[A-Za-z0-9-]{8,64}$/;
const FILE = /^[A-Za-z0-9._-]{1,80}$/;

const WRITE_SCRIPT = `set -e
d="/home/clot/teach/$1/recording"
rm -rf "$d"
mkdir -p "$d"
while read -r name data; do
  printf '%s' "$data" | base64 -d > "$d/$name"
done`;

/** Prints `F <path> <base64>` for each regular file under the skill folder, then `END`; `BIG` when a file or the total is too large to be a skill. */
const READ_SCRIPT = `d="/home/clot/teach/$1/skill"
[ -d "$d" ] || { echo MISSING; exit 0; }
cd "$d" || exit 1
if [ -n "$(find . -type f -size +200k | head -n 1)" ] || [ "$(find . -type f | wc -l)" -gt 60 ]; then echo BIG; exit 0; fi
total=0
for f in $(find . -type f | LC_ALL=C sort); do
  total=$((total + $(wc -c < "$f")))
  [ "$total" -le 400000 ] || { echo BIG; exit 0; }
  echo "F \${f#./} $(base64 -w0 < "$f")"
done
echo END`;

/** Teach's folders in a Clot's container, through `docker exec` as the container's own user. */
export class DockerTeachContainer implements TeachContainer {
  constructor(private exec: (clot: string, args: string[], input?: Buffer, timeoutMs?: number) => Promise<string>) {}

  async writeRecording(clot: string, id: string, files: Map<string, Buffer>): Promise<void> {
    if (!ID.test(id)) throw new Error("not a recording id");
    const lines = [...files].map(([name, data]) => {
      if (!FILE.test(name)) throw new Error(`not a recording file: ${name}`);
      return `${name} ${data.toString("base64")}\n`;
    });
    await this.exec(clot, ["sh", "-c", WRITE_SCRIPT, "sh", id], Buffer.from(lines.join("")), 60_000);
  }

  async readSkill(clot: string, id: string): Promise<{ files: Map<string, Buffer> } | { problem: string }> {
    if (!ID.test(id)) throw new Error("not a recording id");
    const out = await this.exec(clot, ["sh", "-c", READ_SCRIPT, "sh", id], undefined, 60_000);
    const lines = out.split("\n").filter((l) => l !== "");
    if (lines[0] === "MISSING") return { problem: "The skill folder was not written." };
    if (lines[0] === "BIG") return { problem: "The skill folder is over 200 KB." };
    if (lines[lines.length - 1] !== "END") return { problem: "The skill folder could not be read." };
    const files = new Map<string, Buffer>();
    for (const line of lines) {
      const [op, name, data] = line.split(" ");
      if (op === "F" && name) files.set(name, Buffer.from(data ?? "", "base64"));
    }
    return { files };
  }

  async remove(clot: string, id: string): Promise<void> {
    if (!ID.test(id)) throw new Error("not a recording id");
    await this.exec(clot, ["rm", "-rf", `/home/clot/teach/${id}`]);
  }
}
