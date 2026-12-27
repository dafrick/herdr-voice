// Finds and stops the processes a test run left behind (#158): those whose environment names the run's own
// temporary folder. Everything a run starts inherits TMPDIR from it, and an environment is fixed when a program
// starts, so only the run's processes match: never the person's own herdr-core or `herdr-core connect`, nor someone
// else's `ls /tmp/*` or `tail -f` whose command line merely names the folder.
import { readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";

/** A process that is still running. */
export interface Leftover {
  pid: number;
  /** Its command line, with spaces between the arguments. */
  command: string;
  /** When it started (clock ticks since boot): a later process with the same pid is another one. */
  start: string;
}

/**
 * True when one of the variables in `environ` (NUL-separated) has `dir` as its value, a path in it, or a `:` list
 * with one of those: what a process the run started inherits. Text inside a value never counts.
 */
export function inEnvironment(environ: string, dir: string): boolean {
  return environ.split("\0").some((entry) => {
    const eq = entry.indexOf("=");
    return eq > 0 && entry.slice(eq + 1).split(":").some((v) => v === dir || v.startsWith(`${dir}/`));
  });
}

/** The fields of `/proc/<pid>/stat` from the state on (field 3), or null when the process is gone. */
function stat(pid: number): string[] | null {
  try {
    // The name, in brackets, may hold spaces; the fields after it do not.
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

/** The parent of `pid`, or null when it is gone. */
function parent(pid: number): number | null {
  const fields = stat(pid);
  return fields ? Number(fields[1]) : null;
}

/** When `pid` started (field 22 of its stat), or null when it is gone. */
export function startTime(pid: number): string | null {
  return stat(pid)?.[19] ?? null;
}

/** This process and its ancestors: they may carry the folder themselves, and are never leftovers. */
export function selfAndAncestors(): Set<number> {
  const seen = new Set<number>();
  for (let pid: number | null = process.pid; pid && pid > 1 && !seen.has(pid); pid = parent(pid)) seen.add(pid);
  return seen;
}

/**
 * This user's processes whose environment names `dir` or a path in it (`inEnvironment`), but for `except` (by
 * default this process and its ancestors). The command line never counts: anyone's may name the folder. Zombies show
 * no environment, so they do not count.
 */
export function processesUsing(dir: string, except: Set<number> = selfAndAncestors()): Leftover[] {
  return processesWhere((environ) => inEnvironment(environ, dir), except);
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
      const start = startTime(pid);
      const environ = readFileSync(`/proc/${p}/environ`, "utf8");
      const cmdline = readFileSync(`/proc/${p}/cmdline`, "utf8");
      // Read again: a pid that was reused while its files were read is another process.
      if (start === null || startTime(pid) !== start) continue;
      if (cmdline && match(environ, cmdline)) found.push({ pid, command: cmdline.replace(/\0+$/, "").replaceAll("\0", " "), start });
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
      // The pid was found just now; one whose start time differs was reused since, and is not ours.
      if (startTime(p.pid) !== p.start) continue;
      try {
        process.kill(p.pid, signal);
      } catch {
        // exited meanwhile
      }
    }
    await pause(100);
  }
}
