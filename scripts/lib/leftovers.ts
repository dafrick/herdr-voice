// Finds and stops the processes a test run left behind (#158): those whose environment or command line names the
// run's own temporary folder. Everything a run starts inherits TMPDIR from it, so only the run's processes match;
// the person's own herdr-core, or a `herdr-core connect` of theirs, never does.
import { readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";

/** A process that is still running. */
export interface Leftover {
  pid: number;
  /** Its command line, with spaces between the arguments. */
  command: string;
}

/** True when `text` names `dir` itself or a path in it (not `/tmp/a-b` for `/tmp/a`). */
export function names(text: string, dir: string): boolean {
  for (let i = text.indexOf(dir); i !== -1; i = text.indexOf(dir, i + 1)) {
    const next = text[i + dir.length];
    if (next === undefined || next === "/" || next === "\0" || next === ":" || next === " ") return true;
  }
  return false;
}

/** The parent of `pid`, or null when it is gone. */
function parent(pid: number): number | null {
  try {
    // The name, in brackets, may hold spaces; the fields after it do not.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  } catch {
    return null;
  }
}

/** This process and its ancestors: they may carry the folder themselves, and are never leftovers. */
export function selfAndAncestors(): Set<number> {
  const seen = new Set<number>();
  for (let pid: number | null = process.pid; pid && pid > 1 && !seen.has(pid); pid = parent(pid)) seen.add(pid);
  return seen;
}

/**
 * This user's processes whose environment or command line names `dir` or a path in it, but for `except` (by default
 * this process and its ancestors). Zombies show no environment or command line, so they do not count.
 */
export function processesUsing(dir: string, except: Set<number> = selfAndAncestors()): Leftover[] {
  return processesWhere((environ, cmdline) => names(environ, dir) || names(cmdline, dir), except);
}

/** This user's processes, but for `except`, whose environment and command line (NUL-separated) pass `match`. */
export function processesWhere(match: (environ: string, cmdline: string) => boolean, except: Set<number> = selfAndAncestors()): Leftover[] {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return []; // not Linux: tests that start these processes run on Linux only
  }
  const uid = userInfo().uid;
  const found: Leftover[] = [];
  for (const p of pids) {
    const pid = Number(p);
    if (except.has(pid)) continue;
    try {
      // Another user's environment is unreadable anyway; the status line says whose it is without a read error.
      const status = readFileSync(`/proc/${p}/status`, "utf8");
      if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) continue;
      const environ = readFileSync(`/proc/${p}/environ`, "utf8");
      const cmdline = readFileSync(`/proc/${p}/cmdline`, "utf8");
      if (cmdline && match(environ, cmdline)) found.push({ pid, command: cmdline.replace(/\0+$/, "").replaceAll("\0", " ") });
    } catch {
      // gone meanwhile
    }
  }
  return found;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stops what `find` finds: SIGTERM, then SIGKILL for what is still there after `graceMs`, until nothing is found or
 * `ceilingMs` passes. Returns what was still there at the end.
 */
export async function stopAll(find: () => Leftover[], graceMs = 3000, ceilingMs = 15000): Promise<Leftover[]> {
  for (let waited = 0; ; waited += 100) {
    const left = find();
    if (left.length === 0 || waited >= ceilingMs) return left;
    const signal = waited < graceMs ? "SIGTERM" : "SIGKILL";
    for (const p of left) {
      try {
        process.kill(p.pid, signal);
      } catch {
        // exited meanwhile
      }
    }
    await pause(100);
  }
}
