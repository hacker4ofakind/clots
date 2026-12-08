import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

// The folder picker, stubbed with files held in memory.

/** Every file of a folder on disk, by its path within it. */
export function fixtureFiles(dir: string, prefix = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) Object.assign(files, fixtureFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`));
    else files[`${prefix}${entry.name}`] = fs.readFileSync(path.join(dir, entry.name), "utf8");
  }
  return files;
}

/** `showDirectoryPicker` answering a `.claude` folder of these files, as the File System Access API shapes it. */
export async function stubPicker(page: Page, folder: Record<string, string>): Promise<void> {
  await page.addInitScript((files: Record<string, string>) => {
    const entriesOf = (prefix: string) => {
      const found = new Map<string, string>();
      for (const file of Object.keys(files)) {
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length);
        const slash = rest.indexOf("/");
        found.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? "file" : "directory");
      }
      return found;
    };
    const fileHandle = (full: string, name: string) => ({ kind: "file", name, getFile: async () => new File([files[full]!], name, { lastModified: 1 }) });
    const dirHandle = (prefix: string, name: string): unknown => ({
      kind: "directory",
      name,
      getDirectoryHandle: async (child: string) => {
        if (entriesOf(prefix).get(child) !== "directory") throw new DOMException("not found", "NotFoundError");
        return dirHandle(`${prefix}${child}/`, child);
      },
      getFileHandle: async (child: string) => {
        if (entriesOf(prefix).get(child) !== "file") throw new DOMException("not found", "NotFoundError");
        return fileHandle(`${prefix}${child}`, child);
      },
      async *entries() {
        for (const [child, kind] of entriesOf(prefix)) yield [child, kind === "file" ? fileHandle(`${prefix}${child}`, child) : dirHandle(`${prefix}${child}/`, child)];
      },
    });
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => dirHandle("", ".claude");
  }, folder);
}
