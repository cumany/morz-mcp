// Path fence: every tool-supplied path must resolve to a note inside the vault
// root. Mirrors the editor's own conventions (src/storage/paths.ts normalize +
// src/storage/desktop-workspace.ts resolve) so both sides reject the same input,
// with the extra checks an untrusted caller needs: absolute paths, Windows drive
// letters, UNC shares and NUL bytes.
import { normalize } from "./normalize.ts";

/** Workspace-relative markdown extensions, same list as src/storage/paths.ts. */
export const MARKDOWN_EXT = [".md", ".markdown", ".mdown", ".mkd", ".mkdn", ".mdwn", ".txt", ".text"];

export function isMarkdownPath(path: string): boolean {
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 && MARKDOWN_EXT.includes(base.slice(dot));
}

export class PathError extends Error {
  constructor(message: string) { super(message); this.name = "PathError"; }
}

/**
 * Normalize a caller-supplied vault-relative path and verify it stays inside
 * the vault. Returns the clean relative path ("notes/a.md"). Throws PathError
 * on anything that looks like an escape attempt.
 *
 * Note: normalize() defuses leading ".." by popping against an empty stack
 * ("../../etc" → "etc"), which is too surprising to accept silently from an
 * LLM caller — so ".." segments are rejected outright before folding.
 */
export function fencePath(input: string): string {
  if (typeof input !== "string") throw new PathError("path must be a string");
  if (input.includes("\0")) throw new PathError("path contains a NUL byte");
  // Leading slash/backslash (POSIX absolute): normalize() would silently strip it.
  if (/^[\\/]/.test(input)) throw new PathError("absolute paths are not allowed");
  // UNC shares (\\server\share) are covered by the leading-slash check.
  if (/^[a-zA-Z]:/.test(input)) throw new PathError("absolute paths / drive letters are not allowed");
  if (input.split(/[\\/]/).includes("..")) throw new PathError(`path must not contain "..": ${input}`);
  const rel = normalize(input);
  if (!rel) throw new PathError("path is empty");
  if (rel.startsWith("/") || rel.includes(":")) throw new PathError(`path escapes the vault: ${input}`);
  return rel;
}

/** Absolute filesystem path for a fenced relative path. `rel` must come from fencePath. */
export function withinRoot(root: string, rel: string): string {
  const base = root.replace(/[\\/]+$/, "");
  return `${base}/${rel}`;
}
