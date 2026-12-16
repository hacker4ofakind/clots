import type { FolderChange, FolderState, MemoryFolders } from "../../src/agent/memory-folder.js";

/** The Clots' memory folders, in memory. A test can make one fail or hang, and write in it as only root could. */
export class FakeFolders implements MemoryFolders {
  folders = new Map<string, FolderState>();
  failRead = new Set<string>();
  failWrite = new Set<string>();
  /** Clots whose folder does not answer until `release` is called. */
  hang = new Set<string>();
  private held: (() => void)[] = [];
  writes: { clot: string; change: FolderChange }[] = [];
  /** Called after each write, to stop something half-way. */
  afterWrite?: (clot: string) => void;

  private async wait(clot: string): Promise<void> {
    if (this.hang.has(clot)) await new Promise<void>((resolve) => this.held.push(resolve));
  }

  release(): void {
    this.hang.clear();
    for (const go of this.held.splice(0)) go();
  }

  async read(clot: string): Promise<FolderState | undefined> {
    await this.wait(clot);
    if (this.failRead.has(clot)) throw new Error("docker is not running");
    const folder = this.folders.get(clot);
    return folder && { files: new Map(folder.files), index: folder.index };
  }

  async write(clot: string, change: FolderChange): Promise<void> {
    await this.wait(clot);
    if (this.failWrite.has(clot)) throw new Error("docker is not running");
    this.writes.push({ clot, change });
    const folder = this.folders.get(clot) ?? { files: new Map(), index: null };
    for (const [file, text] of Object.entries(change.put)) folder.files.set(file, text);
    for (const file of change.remove) folder.files.delete(file);
    if (change.index !== undefined) folder.index = change.index;
    this.folders.set(clot, folder);
    this.afterWrite?.(clot);
  }

  put(clot: string, file: string, text: string): void {
    const folder = this.folders.get(clot) ?? { files: new Map(), index: null };
    folder.files.set(file, text);
    this.folders.set(clot, folder);
  }

  remove(clot: string, file: string): void {
    this.folders.get(clot)?.files.delete(file);
  }

  file(clot: string, file: string): string | undefined {
    return this.folders.get(clot)?.files.get(file);
  }

  index(clot: string): string | null | undefined {
    return this.folders.get(clot)?.index;
  }
}
