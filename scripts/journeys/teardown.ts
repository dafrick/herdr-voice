// The journeys' global teardown (#158): once every path has ended, no process of a sandbox of this working tree may
// be left. A path's fixture stops its sandbox, and a sandbox's watchdog stops it when the worker died first, so one
// still running here means a path's teardown failed: the run fails, naming each, and they are stopped. Two
// Playwright runs in one working tree at once are not supported (they share an outputDir): each teardown would stop
// the other's sandboxes.
import { join } from "node:path";
import { sandboxPrefix } from "../dev.ts";
import { inEnvironment, processesWhere, stopAll } from "../lib/leftovers.ts";
import type { Leftover } from "../lib/leftovers.ts";
import { repoRoot } from "../lib/repo.ts";

/**
 * The processes of this working tree's sandboxes: a sandbox's core session and a path in the dev folder in their
 * environment (herdr-core starts its server with a cleaned one that keeps the XDG folders, not HERDR_VOICE_DEV_DIR).
 */
export function sandboxProcesses(dev: string): Leftover[] {
  return processesWhere((environ) => inEnvironment(environ, dev) && environ.split("\0").some((v) => v.startsWith(`HC_SESSION=herdr-app-${sandboxPrefix}`)));
}

export default async function teardown(): Promise<void> {
  const dev = process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev");
  const left = sandboxProcesses(dev);
  if (left.length === 0) return;
  // A watchdog may be stopping them now: it gets the time stopAll gives before it kills.
  const stuck = await stopAll(() => sandboxProcesses(dev));
  const lines = left.map((p) => `  ${p.pid}: ${p.command}`).join("\n");
  const still = stuck.length ? `\n${stuck.length} would not stop.` : "";
  throw new Error(`journeys left ${left.length} sandbox process${left.length === 1 ? "" : "es"} running (#158); stopped them:\n${lines}${still}`);
}
