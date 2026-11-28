// mtime-cached vault scan. Noteriv rescans and re-reads every file on each
// query; this layer caches parse results per file keyed by (mtime, size) and
// only re-reads what changed, so search/tags/backlinks stay cheap on big
// vaults. Link→file resolution is an approximation of the editor's rules
// (exact path, path-without-ext, unique stem, unique suffix) — documented in
// docs/MCP.md; the editor remains the authority for link rewrites.
import type { Vault, NoteRef } from "./vault.ts";
import { READ_LIMIT_BYTES } from "./vault.ts";
import { extractLinks, extractTags, noteTitle, type ExtractedLink } from "./markdown.ts";
import { basename } from "./normalize.ts";

interface CachedFile {
  mtime: number;
  size: number;
  text: string;
  lines: string[];
  tags: string[];
  links: ExtractedLink[];
  title: string;
  tooBig?: boolean;
}

export interface SearchHit {
  path: string;
  title: string;
  score: number;
  matches: Array<{ line: number; text: string }>;
}

const stripExt = (path: string) => path.replace(/\.[^.]+$/, "");

export class VaultScan {
  private cache = new Map<string, CachedFile>();
  private scannedAt = 0;

  /** Re-list the vault and re-parse only files whose mtime/size changed. */
  async refresh(vault: Vault, maxAgeMs = 3000): Promise<void> {
    if (Date.now() - this.scannedAt < maxAgeMs) return;
    const notes: NoteRef[] = await vault.listNotes("", 10000);
    const seen = new Set<string>();
    for (const note of notes) {
      seen.add(note.path);
      const cached = this.cache.get(note.path);
      if (cached && cached.mtime === note.mtime && cached.size === note.size) continue;
      if (note.size > READ_LIMIT_BYTES) {
        // Too big to hold for search; metadata only (no read).
        this.cache.set(note.path, { mtime: note.mtime, size: note.size, text: "", lines: [], tags: [], links: [], title: basename(note.path), tooBig: true });
        continue;
      }
      const text = await vault.readText(note.path).catch(() => "");
      const tags = extractTags(text).map(entry => entry.tag);
      this.cache.set(note.path, {
        mtime: note.mtime,
        size: note.size,
        text,
        lines: text.split("\n"),
        tags,
        links: extractLinks(text),
        title: noteTitle(text, note.path),
      });
    }
    for (const path of [...this.cache.keys()]) {
      if (!seen.has(path)) this.cache.delete(path);   // deleted externally
    }
    this.scannedAt = Date.now();
  }

  files(): string[] { return [...this.cache.keys()]; }

  /**
   * Substring search, one whitespace-separated term at a time: a note scores
   * by distinct terms matched plus a title bonus; up to 3 matching lines are
   * returned per note.
   */
  search(query: string, limit = 20): SearchHit[] {
    const terms = query.trim().split(/\s+/).filter(Boolean).map(term => term.toLowerCase());
    if (!terms.length) return [];
    const hits: SearchHit[] = [];
    for (const [path, file] of this.cache) {
      if (file.tooBig) continue;
      const titleLower = file.title.toLowerCase();
      const matched = new Set<string>();
      const matches: SearchHit["matches"] = [];
      file.lines.forEach((line, index) => {
        const lower = line.toLowerCase();
        for (const term of terms) {
          if (lower.includes(term)) {
            matched.add(term);
            if (matches.length < 3 && matches.every(entry => entry.line !== index)) {
              matches.push({ line: index, text: line.trim().slice(0, 200) });
            }
          }
        }
      });
      if (!matched.size) continue;
      let score = matched.size;
      for (const term of terms) if (titleLower.includes(term)) score += 2;
      hits.push({ path, title: file.title, score, matches });
    }
    return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, Math.max(1, Math.min(limit, 100)));
  }

  /** tag → note paths, aggregated over the cache. */
  tagMap(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const [path, file] of this.cache) {
      for (const tag of file.tags) {
        const list = map.get(tag) ?? [];
        list.push(path);
        map.set(tag, list);
      }
    }
    return map;
  }

  /**
   * Resolve a link target to a note path (approximation, first match wins):
   * exact path (case-insensitive), path without extension, unique stem, then
   * unique path-suffix match.
   */
  resolveLink(linkPath: string): string | null {
    const clean = linkPath.trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const lowerNoExt = stripExt(lower);
    const stem = stripExt(basename(clean)).toLowerCase();
    let stemHit: string | null = null;
    let stemCount = 0;
    let suffixHit: string | null = null;
    let suffixCount = 0;
    for (const path of this.cache.keys()) {
      const pathLower = path.toLowerCase();
      if (pathLower === lower || pathLower === lowerNoExt) return path;
      if (stripExt(pathLower) === lowerNoExt) return path;
      if (stripExt(basename(path)).toLowerCase() === stem) { stemHit = path; stemCount++; }
      if (pathLower.endsWith(`/${lower}`) || pathLower.endsWith(`/${lowerNoExt}`)) { suffixHit = path; suffixCount++; }
    }
    if (stemCount === 1) return stemHit;
    if (suffixCount === 1) return suffixHit;
    return null;
  }

  /** Notes linking to `target` (resolved), with the line the link appears on. */
  backlinks(target: string): Array<{ from: string; line: number; link: string; isEmbed: boolean }> {
    const out: Array<{ from: string; line: number; link: string; isEmbed: boolean }> = [];
    for (const [path, file] of this.cache) {
      if (path === target) continue;
      for (const link of file.links) {
        if (!link.linkPath) continue;
        if (this.resolveLink(link.linkPath) === target) {
          out.push({ from: path, line: link.line, link: link.link, isEmbed: link.isEmbed });
        }
      }
    }
    return out;
  }

  outgoing(path: string): ExtractedLink[] {
    return this.cache.get(path)?.links ?? [];
  }

  tagsOf(path: string): string[] {
    return this.cache.get(path)?.tags ?? [];
  }

  stats() {
    let bytes = 0;
    let words = 0;
    const tagCounts = new Map<string, number>();
    const recent: Array<{ path: string; title: string; mtime: number }> = [];
    for (const [path, file] of this.cache) {
      bytes += file.size;
      // Word count: whitespace-separated runs + CJK characters.
      words += (file.text.match(/[^\s]+/g)?.length ?? 0) + (file.text.match(/[\p{Script=Han}]/gu)?.length ?? 0);
      for (const tag of file.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      recent.push({ path, title: file.title, mtime: file.mtime });
    }
    recent.sort((a, b) => b.mtime - a.mtime);
    return {
      notes: this.cache.size,
      bytes,
      words,
      topTags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([tag, count]) => ({ tag, count })),
      recentNotes: recent.slice(0, 10),
    };
  }
}
