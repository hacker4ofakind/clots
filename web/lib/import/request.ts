import { IMPORT_LIMITS, importItemSchema, type ImportBody, type ImportFilesBody, type ImportItem } from "@clots/ui-api-schemas";
import { keys, type Choices } from "./rows";
import { CHANGED_WHILE_IMPORTING, type Manifest, type UploadFile } from "./scan";

/**
 * Turns what was chosen into the daemon's requests: the files of uploaded items in requests of under 4 MB encoded each, then the
 * items. Files are read item by item as they are sent, and a read that fails fails only its row.
 */

export interface ImportChoices extends Choices {
  importId: string;
  /** The Clot whose chat the summary is posted in. */
  clot: string;
  /** The memory rows' Clots, by key. */
  memoryClots: Record<string, string>;
  /** Git plugins sent as their picked files instead (a fetch that failed). */
  snapshot?: Set<string>;
}

export interface ImportRequests {
  uploads: ImportFilesBody[];
  body: ImportBody;
  failed: { key: string; name: string; reason: string }[];
}

/** Room kept in each request for the JSON around the files. */
const REQUEST_MARGIN = 64 * 1024;

function base64(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The requests that carry one item's files. */
function chunks(importId: string, key: string, files: UploadFile[]): ImportFilesBody[] {
  const out: ImportFilesBody[] = [];
  let batch: ImportFilesBody["files"] = [];
  let size = 0;
  for (const file of files) {
    const data = base64(file.data);
    const cost = data.length + file.path.length + 40;
    if (batch.length > 0 && (size + cost > IMPORT_LIMITS.requestBytes - REQUEST_MARGIN || batch.length >= IMPORT_LIMITS.skillFiles)) {
      out.push({ importId, key, files: batch });
      batch = [];
      size = 0;
    }
    batch.push({ path: file.path, data });
    size += cost;
  }
  if (batch.length > 0) out.push({ importId, key, files: batch });
  return out;
}

export async function buildRequests(manifest: Manifest, choices: ImportChoices): Promise<ImportRequests> {
  const uploads: ImportFilesBody[] = [];
  const items: ImportItem[] = [];
  const failed: ImportRequests["failed"] = [];
  const { importId } = choices;
  const chosen = (key: string) => choices.checked[key] === true;
  const scope = (key: string) => choices.scope[key] ?? null;

  /** Adds an item once its names pass the daemon's checks, so one bad name never refuses the whole request. */
  const add = (key: string, name: string, item: unknown, files?: UploadFile[]) => {
    const checked = importItemSchema.safeParse(item);
    if (!checked.success) return void failed.push({ key, name, reason: "Its name or its contents are not ones Clots can take." });
    if (files) uploads.push(...chunks(importId, key, files));
    items.push(checked.data);
  };

  const read = async (key: string, name: string, files: () => Promise<UploadFile[]>): Promise<UploadFile[] | undefined> => {
    try {
      const all = await files();
      const big = all.find((file) => file.data.length > IMPORT_LIMITS.fileBytes);
      if (big) {
        failed.push({ key, name, reason: `${big.path} is over 1 MB.` });
        return undefined;
      }
      if (all.length === 0) {
        failed.push({ key, name, reason: "It has no files to upload." });
        return undefined;
      }
      return all;
    } catch {
      failed.push({ key, name, reason: CHANGED_WHILE_IMPORTING });
      return undefined;
    }
  };

  for (const [i, plugin] of manifest.plugins.entries()) {
    const key = keys.plugin(i);
    if (!chosen(key)) continue;
    // A service plugin with nothing but servers has no files to bring over: its servers are set up as services.
    if (plugin.mcp && plugin.empty !== undefined) continue;
    if (plugin.kind === "git" && plugin.source && !choices.snapshot?.has(key)) {
      add(key, plugin.name, { kind: "git-plugin", key, name: plugin.name, marketplace: plugin.marketplace, source: plugin.source, clot: scope(key) });
      continue;
    }
    const files = await read(key, plugin.name, () => plugin.files());
    if (files) add(key, plugin.name, { kind: "snapshot-plugin", key, name: plugin.name, marketplace: plugin.marketplace, clot: scope(key) }, files);
  }
  for (const [type, list] of [["skill", manifest.skills], ["agent", manifest.agents], ["command", manifest.commands]] as const) {
    for (const [i, item] of list.entries()) {
      const key = keys[type](i);
      if (!chosen(key)) continue;
      const files = await read(key, item.name, () => item.files());
      if (files) add(key, item.name, { kind: type, key, name: item.name, clot: scope(key) }, files);
    }
  }
  for (const [i, rule] of manifest.rules.entries()) {
    const key = keys.rule(i);
    if (chosen(key)) add(key, rule.path, { kind: "rule", key, path: rule.path, text: rule.text });
  }
  for (const [key, folder] of Object.entries(choices.memories)) {
    const project = manifest.projects.find((p) => p.folder === folder);
    const clot = choices.memoryClots[key];
    if (!project || !clot) continue;
    add(key, `Memories for ${clot}`, { kind: "memory", key, clot, folder: project.folder, files: project.files.filter((f) => f.name.endsWith(".md") && !f.name.startsWith(".")), ...(project.index === undefined ? {} : { index: project.index }) });
  }

  const body: ImportBody = { importId, clot: choices.clot, items };
  // Project memories are the large items: those past what one request may hold are left for another import.
  const encoder = new TextEncoder();
  while (encoder.encode(JSON.stringify(body)).length > IMPORT_LIMITS.importBytes) {
    const at = body.items.findLastIndex((item) => item.kind === "memory");
    if (at < 0) break;
    const [dropped] = body.items.splice(at, 1);
    failed.push({ key: dropped!.key, name: "Project memories", reason: "Too much to import at once. Import it on its own." });
  }
  return { uploads, body, failed };
}
