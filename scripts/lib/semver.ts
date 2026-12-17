// Release tags as semantic versions (ADR 0003: `<module>-vX.Y.Z`, with an optional pre-release part).
//
//   node scripts/lib/semver.ts newest-tag <module>   print the newest `<module>-v*` release tag of this repo, if any

import { repoRoot } from "./repo.ts";
import { run } from "./tools.ts";

interface Version {
  core: [number, number, number];
  pre: string[];
}

function parse(version: string): Version | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}

/** Semantic version precedence: a pre-release comes before its release; identifiers compare as numbers or text. */
function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** The newest of `tags` that is a release of `module`, pre-releases included; null when there is none. */
export function newestReleaseTag(tags: string[], module: string): string | null {
  let best: { tag: string; v: Version } | null = null;
  for (const tag of tags) {
    if (!tag.startsWith(`${module}-v`)) continue;
    const v = parse(tag.slice(module.length + 2));
    if (v && (!best || compare(v, best.v) > 0)) best = { tag, v };
  }
  return best?.tag ?? null;
}

if (import.meta.main) {
  const [cmd, module] = process.argv.slice(2);
  if (cmd !== "newest-tag" || !module) {
    console.error("usage: node scripts/lib/semver.ts newest-tag <module>");
    process.exit(2);
  }
  const r = run("git", ["tag", "--list", `${module}-v*`], { cwd: repoRoot });
  if (r.status !== 0) {
    console.error(r.output);
    process.exit(1);
  }
  const tag = newestReleaseTag(r.stdout.split("\n").filter(Boolean), module);
  if (tag) console.log(tag);
}
