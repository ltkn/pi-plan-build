/**
 * Temporary directories for tests, removed when the test file's process exits, so repeated runs never fill the
 * disk. The process's whole `TMPDIR` moves into a folder of its own first: everything pb puts in the temp
 * directory — a gate copy included — then lands here and goes with the process, leaving the real one untouched.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const made: string[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tmp-"));
process.env.TMPDIR = tmp;
process.once("exit", () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}
