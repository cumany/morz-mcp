// Soft delete, byte-compatible with the editor's own trash (src/core/trash.ts):
// items move to `.trash/<id>/<name>` and `.trash/index.json` records the
// original path, so anything the MCP server deletes shows up in Morz's trash
// UI and can be restored from there. Files only in v1 — folder deletion is a
// much bigger blast radius and the tools are about notes.
import { promises as fs } from "node:fs";
import { fencePath, withinRoot } from "./paths.ts";
import { basename } from "./normalize.ts";

export const TRASH_DIR = ".trash";
export const TRASH_INDEX = ".trash/index.json";

/** Same shape as core/trash.ts TrashItem — the editor reads this back. */
export interface TrashItem {
  id: string;
  name: string;
  originalPath: string;
  deletedAt: number;
  kind: "file" | "directory";
  files: string[];
  size: number;
}

async function readIndex(root: string): Promise<TrashItem[]> {
  try {
    return JSON.parse(await fs.readFile(withinRoot(root, TRASH_INDEX), "utf8")) as TrashItem[];
  } catch { return []; }
}

async function writeIndex(root: string, items: TrashItem[]): Promise<void> {
  await fs.writeFile(withinRoot(root, TRASH_INDEX), JSON.stringify(items, null, 2), "utf8");
}

/** Move a note into the trash. Returns the trash item, or null if it vanished. */
export async function moveToTrash(root: string, input: string): Promise<TrashItem | null> {
  const rel = fencePath(input);
  const absolute = withinRoot(root, rel);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) return null;
  const name = basename(rel);
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  // 核心约定（src/core/trash.ts）：item 目录已经含文件名段（.trash/<id>/<name>/），
  // files[] 相对于它 —— 文件落在 .trash/<id>/<name>/<name>。
  const base = `${TRASH_DIR}/${id}/${name}`;
  await fs.mkdir(withinRoot(root, base), { recursive: true });
  await fs.copyFile(absolute, withinRoot(root, `${base}/${name}`));
  await fs.rm(absolute);
  const item: TrashItem = {
    id,
    name,
    originalPath: rel,
    deletedAt: Date.now(),
    kind: "file",
    files: [name],
    size: stat.size,
  };
  const items = await readIndex(root);
  items.unshift(item);
  await writeIndex(root, items);
  return item;
}
