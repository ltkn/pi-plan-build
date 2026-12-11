/**
 * The files a brief, a finding or a question already names, proven to exist in the workspace: a fresh
 * run (test writer, reviewer, explorer, a fix-pass builder) starts from the caller's map instead of
 * re-exploring the project to rediscover the same entry points. Extraction is pb's, from texts the
 * caller already wrote — the brief's Pointers section chief among them — so no second list can drift
 * from the first. A path with its `:line` is kept as written; existence is judged on the path alone.
 */
import * as fs from "node:fs";
import { absolutePath, locate, shownPath } from "./workspace.ts";

/** How many start-here pointers one brief may carry: a map, not a second copy of the tree. */
export const MAX_POINTERS = 24;

const SEGMENT = "[A-Za-z0-9_][A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_][A-Za-z0-9_-]*)*";
/** A path as prose writes it: `src/order.mjs:12`, `../web/src/view.mjs`, or a dotted file name alone (`package.json`). */
const PATHISH = new RegExp(`\\.\\./${SEGMENT}(?:/${SEGMENT})+(?::\\d+)?|${SEGMENT}(?:/${SEGMENT})+(?::\\d+)?|${SEGMENT}\\.[A-Za-z0-9]{1,10}(?::\\d+)?`, "g");

/**
 * The existing workspace paths the given texts name, in first-mention order, shown paths (`../<repo>/…`
 * in a sibling) with a `:line` kept where the text gave one. A path named twice keeps its lined form;
 * names that don't exist, and URLs' path-shaped tails that resolve to nothing, never appear.
 */
export function pointersIn(cwd: string, texts: readonly string[]): string[] {
  const found = new Map<string, string>();
  for (const text of texts) {
    for (const candidate of text.matchAll(PATHISH)) {
      const raw = candidate[0];
      const line = /:(\d+)$/.exec(raw)?.[1];
      const shown = line ? raw.slice(0, -line.length - 1) : raw;
      const at = locate(cwd, shown);
      if (!at) continue;
      let exists = false;
      try {
        exists = fs.existsSync(absolutePath(at));
      } catch {
        exists = false;
      }
      if (!exists) continue;
      const key = shownPath(at.repo.name, at.rel);
      if (!found.has(key) && found.size >= MAX_POINTERS) break;
      const value = line ? `${key}:${line}` : key;
      const prior = found.get(key);
      if (!prior || (!prior.includes(":") && value.includes(":"))) found.set(key, value);
    }
    if (found.size >= MAX_POINTERS) break;
  }
  return [...found.values()].slice(0, MAX_POINTERS);
}

/** The same pointers as a scratch copy names them: a sibling `../<name>/…` there is `../sibling-<name>/…` (`privateWorkspace`, research.ts). */
export const copyPointers = (pointers: string[]): string[] => pointers.map((p) => p.replace(/^\.\.\/([^/]+)\//, "../sibling-$1/"));
