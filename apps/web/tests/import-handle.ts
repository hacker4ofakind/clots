import type { DirHandle, FileHandle } from "@/lib/import/scan";

/**
 * An in-memory folder in the shape of the File System Access API, from a map of paths to text. It records every file whose
 * content was read, so a test can tell what the scanner opened.
 */
export function memoryHandle(files: Record<string, string>, o: { opened?: string[]; failing?: Set<string>; mtimes?: Record<string, number> } = {}): DirHandle {
  const entriesOf = (prefix: string) => {
    const found = new Map<string, "file" | "directory">();
    for (const file of Object.keys(files)) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      const slash = rest.indexOf("/");
      found.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? "file" : "directory");
    }
    return found;
  };
  const fileHandle = (path: string, name: string): FileHandle => ({
    kind: "file",
    name,
    async getFile() {
      const data = new TextEncoder().encode(files[path]!);
      const read = <T>(value: () => T, note = path): Promise<T> => {
        if (o.failing?.has(path)) return Promise.reject(new DOMException("changed on disk", "NotReadableError"));
        o.opened?.push(note);
        return Promise.resolve(value());
      };
      return {
        size: data.length,
        lastModified: o.mtimes?.[path] ?? 1,
        text: () => read(() => files[path]!),
        arrayBuffer: () => read(() => data.buffer.slice(0) as ArrayBuffer),
        slice: (start: number, end: number) => ({ text: () => read(() => new TextDecoder().decode(data.subarray(start, end)), `${path}[${start}:${end}]`) }),
      };
    },
  });
  const dirHandle = (prefix: string, name: string): DirHandle => ({
    kind: "directory",
    name,
    async getDirectoryHandle(child: string) {
      if (entriesOf(prefix).get(child) !== "directory") throw new DOMException("not found", "NotFoundError");
      return dirHandle(`${prefix}${child}/`, child);
    },
    async getFileHandle(child: string) {
      if (entriesOf(prefix).get(child) !== "file") throw new DOMException("not found", "NotFoundError");
      return fileHandle(`${prefix}${child}`, child);
    },
    async *entries() {
      for (const [child, kind] of [...entriesOf(prefix)].sort()) yield [child, kind === "file" ? fileHandle(`${prefix}${child}`, child) : dirHandle(`${prefix}${child}/`, child)] as const;
    },
  });
  return dirHandle("", ".claude");
}
