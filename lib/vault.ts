// Vault filesystem layer: list/read/write/append on real markdown files under
// a root folder. All paths arrive as caller-supplied strings and pass through
// fencePath() before touching the disk. Write safety model:
//   - last-write-wins by default, but write/append accept an optional
//     expectedMtime (optimistic concurrency): when the file changed since the
//     caller last read it, the write is refused and the current mtime returned,
//     so the model re-reads instead of clobbering a human's edit.
//   - reading is capped so a huge note cannot flood the client context.
import { promises as fs } from "node:fs";
import { join as pathJoin } from "node:path";
import { fencePath, isMarkdownPath, PathError, withinRoot } from "./paths.ts";
import { basename, dirname } from "./normalize.ts";

/** Directories never listed or scanned (mirrors the editor's tree walk). */
const SKIP_DIRS = new Set([".git", "node_modules", ".obsidian", ".trash", ".Trash", "__pycache__", ".morz-backup"]);
/** Read cap: a 1MB note is already far beyond what a model should ingest. */
export const READ_LIMIT_BYTES = 1024 * 1024;

export class VaultError extends Error {
  readonly code: string;
  readonly currentMtime?: number;
  constructor(code: string, message: string, currentMtime?: number) {
    super(message);
    this.name = "VaultError";
    this.code = code;
    this.currentMtime = currentMtime;
  }
}

export interface NoteRef { path: string; mtime: number; size: number; }

export class Vault {
  // 注意：不用 TS 参数属性（constructor(readonly ...)）——Node 的 strip-only
  // 模式不支持这种语法，本包要能被 node 直接运行。
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** All markdown notes under root, recursively, hidden/skip dirs excluded. */
  async listNotes(folder = "", limit = 1000): Promise<NoteRef[]> {
    const prefix = folder ? fencePath(folder) : "";
    const out: NoteRef[] = [];
    await this.walk(prefix, out, limit);
    return out;
  }

  private async walk(prefix: string, out: NoteRef[], limit: number): Promise<void> {
    if (out.length >= limit) return;
    const absolute = prefix ? withinRoot(this.root, prefix) : this.root;
    let entries;
    try { entries = await fs.readdir(absolute, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (out.length >= limit) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
        await this.walk(rel, out, limit);
      } else if (entry.isFile() && isMarkdownPath(entry.name)) {
        const stat = await fs.stat(withinRoot(this.root, rel)).catch(() => null);
        if (stat) out.push({ path: rel, mtime: stat.mtimeMs, size: stat.size });
      }
    }
  }

  private async statRel(rel: string) {
    return fs.stat(withinRoot(this.root, rel)).catch(() => null);
  }

  /** Read a note. Text over the cap is truncated; the response says so. */
  async readNote(input: string): Promise<{ path: string; text: string; mtime: number; size: number; truncated: boolean }> {
    const rel = fencePath(input);
    const absolute = withinRoot(this.root, rel);
    const stat = await this.statRel(rel);
    if (!stat || stat.isDirectory()) throw new VaultError("not_found", `Note not found: ${rel}`);
    const buffer = await fs.readFile(absolute);
    const truncated = buffer.length > READ_LIMIT_BYTES;
    const slice = truncated ? buffer.subarray(0, READ_LIMIT_BYTES) : buffer;
    return {
      path: rel,
      text: slice.toString("utf8"),
      mtime: stat.mtimeMs,
      size: stat.size,
      truncated,
    };
  }

  /**
   * Create or overwrite a note. Parent folders are created as needed.
   * expectedMtime: refuse when the file changed since the caller's last read
   * (omit for new files or to deliberately clobber).
   */
  async writeNote(input: string, text: string, expectedMtime?: number): Promise<{ path: string; mtime: number; created: boolean }> {
    if (typeof text !== "string") throw new VaultError("bad_request", "text must be a string");
    const rel = fencePath(input);
    const absolute = withinRoot(this.root, rel);
    const existing = await this.statRel(rel);
    if (existing?.isDirectory()) throw new VaultError("bad_request", `Path is a folder: ${rel}`);
    if (existing && expectedMtime !== undefined && Math.abs(existing.mtimeMs - expectedMtime) > 50) {
      // 容差 50ms：Windows 上连续两次 stat 的 mtimeMs 实测会漂移几毫秒；
      // 人在模型读取后 50ms 内手改的概率可以忽略。
      throw new VaultError("mtime_conflict",
        `File changed since you read it (${rel}). Re-read it and merge your changes.`,
        existing.mtimeMs);
    }
    if (!isMarkdownPath(rel)) throw new VaultError("bad_request", "write_note only accepts markdown/text files");
    const parent = dirname(rel);
    if (parent) await fs.mkdir(withinRoot(this.root, parent), { recursive: true });
    await fs.writeFile(absolute, text, "utf8");
    const stat = await this.statRel(rel);
    return { path: rel, mtime: stat?.mtimeMs ?? Date.now(), created: !existing };
  }

  /** Append to a note (created when missing), with the same mtime guard. */
  async appendNote(input: string, text: string, expectedMtime?: number): Promise<{ path: string; mtime: number }> {
    if (typeof text !== "string") throw new VaultError("bad_request", "text must be a string");
    const rel = fencePath(input);
    const existing = await this.statRel(rel);
    if (existing?.isDirectory()) throw new VaultError("bad_request", `Path is a folder: ${rel}`);
    if (existing && expectedMtime !== undefined && Math.abs(existing.mtimeMs - expectedMtime) > 50) {
      // 容差 50ms：Windows 上连续两次 stat 的 mtimeMs 实测会漂移几毫秒；
      // 人在模型读取后 50ms 内手改的概率可以忽略。
      throw new VaultError("mtime_conflict",
        `File changed since you read it (${rel}). Re-read it and merge your changes.`,
        existing.mtimeMs);
    }
    const parent = dirname(rel);
    if (parent) await fs.mkdir(withinRoot(this.root, parent), { recursive: true });
    await fs.appendFile(withinRoot(this.root, rel), text, "utf8");
    const stat = await this.statRel(rel);
    return { path: rel, mtime: stat?.mtimeMs ?? Date.now() };
  }

  /** Metadata for one note (existence check + title support in the shell). */
  async statNote(input: string) {
    const rel = fencePath(input);
    const stat = await this.statRel(rel);
    if (!stat) throw new VaultError("not_found", `Note not found: ${rel}`);
    return { path: rel, mtime: stat.mtimeMs, size: stat.size, isFile: stat.isFile() };
  }

  async readText(rel: string): Promise<string> {
    return fs.readFile(withinRoot(this.root, rel), "utf8");
  }
}

export { fencePath, PathError, basename, pathJoin };
