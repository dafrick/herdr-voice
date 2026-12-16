// The mod's earful.lock.json (ADR 0016: CI refuses a lock file that names a release that does not exist or whose
// checksums differ; add-repo-foundation design 5). The lock names an Earful version, the protocol it speaks and, per
// platform, the tarball's URL and SHA-256 (add-voice-dictation design 10). `lock-check` checks its form offline.
// Online (`just earful-lock-verify`: CI when the lock changes, and the mod's release) it also downloads the
// release's SHA256SUMS and schema (a draft or missing release has none), compares each checksum, makes sure each
// tarball can be downloaded and that the protocol matches the released schema. Each request gives up after
// `fetchTimeoutMs`. Without a network that is a note locally and a failure in CI. Before the first Earful release
// there is no lock file (task 8.1).
//
//   node scripts/check/earful-lock.ts    the online check
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assetUrl, earfulArches, earfulTarball, parseSums, platformKey, releaseTag, schemaAsset, semver, sumsAsset } from "../lib/release.ts";
import { skipped } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

export const lockPath = "modules/herdr-voice/mod/earful.lock.json";

/** `fetch`, or a fake of it in tests. */
export type Fetch = (url: string, init?: { method?: string; signal?: AbortSignal }) => Promise<Response>;

/** How long one request may take. */
export const fetchTimeoutMs = 15_000;

interface Lock {
  version: string;
  protocol: string;
  assets: Record<string, { url: string; sha256: string }>;
}

/** The lock's problems with its own shape, or the lock. */
function parseLock(text: string): Lock | string {
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch (e) {
    return `is not JSON: ${(e as Error).message}`;
  }
  const l = lock as Partial<Lock>;
  if (typeof l !== "object" || l === null) return "must be an object";
  if (typeof l.version !== "string" || !semver.test(l.version)) return "`version` must be an Earful version such as \"0.1.0\"";
  if (typeof l.protocol !== "string" || !semver.test(l.protocol)) return "`protocol` must be a protocol version such as \"1.0.0\"";
  if (typeof l.assets !== "object" || l.assets === null) return "`assets` must map each platform to {url, sha256}";
  const want = earfulArches.map(platformKey);
  const have = Object.keys(l.assets).sort();
  if (have.join() !== [...want].sort().join()) return `\`assets\` must list exactly ${want.join(", ")}`;
  for (const [key, a] of Object.entries(l.assets)) {
    if (typeof a?.url !== "string" || typeof a?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256)) {
      return `\`assets.${key}\` must be {url, sha256} with a 64-digit lower-case hex sha256`;
    }
  }
  return l as Lock;
}

/** Every problem with the lock file under `root`, checked against the release it names. */
export async function checkEarfulLock(
  root: string,
  opts: { online?: boolean; fetch?: Fetch } = {},
): Promise<{ problems: ToolProblem[]; notes: string[] }> {
  const online = opts.online ?? true;
  const fetchFn: Fetch = opts.fetch ?? fetch;
  const get = (url: string, method = "GET") => fetchFn(url, { method, signal: AbortSignal.timeout(fetchTimeoutMs) });
  const problems: ToolProblem[] = [];
  const notes: string[] = [];
  const problem = (rule: string, message: string) => problems.push({ file: lockPath, rule: `earful-lock.${rule}`, message });
  if (!existsSync(join(root, lockPath))) {
    notes.push(`${lockPath}: no earful.lock.json yet; the mod cannot be released until it names an Earful release (task 8.1)`);
    return { problems, notes };
  }
  const lock = parseLock(readFileSync(join(root, lockPath), "utf8"));
  if (typeof lock === "string") {
    problem("format", lock);
    return { problems, notes };
  }
  const tag = releaseTag("earful", lock.version);
  for (const arch of earfulArches) {
    const want = assetUrl(tag, earfulTarball(lock.version, arch));
    if (lock.assets[platformKey(arch)].url !== want) problem("url", `\`assets.${platformKey(arch)}.url\` must be ${want}`);
  }
  if (problems.length || !online) return { problems, notes };

  try {
    const sumsResponse = await get(assetUrl(tag, sumsAsset));
    if (!sumsResponse.ok) {
      problem("release", `release ${tag} has no ${sumsAsset} (HTTP ${sumsResponse.status}): it does not exist or is not published`);
      return { problems, notes };
    }
    const sums = parseSums(await sumsResponse.text());
    for (const arch of earfulArches) {
      const name = earfulTarball(lock.version, arch);
      const key = platformKey(arch);
      const released = sums.get(name);
      if (released !== lock.assets[key].sha256) {
        problem("checksum", `\`assets.${key}.sha256\` is ${lock.assets[key].sha256}, but ${tag}'s ${sumsAsset} says ${released ?? "nothing"} for ${name}`);
        continue;
      }
      const head = await get(lock.assets[key].url, "HEAD");
      if (!head.ok) problem("asset", `${lock.assets[key].url} cannot be downloaded (HTTP ${head.status})`);
    }
    const schema = await get(assetUrl(tag, schemaAsset));
    if (!schema.ok) {
      problem("protocol", `release ${tag} has no ${schemaAsset} (HTTP ${schema.status})`);
    } else {
      const text = await schema.text();
      let protocol: string | undefined;
      try {
        protocol = (JSON.parse(text) as { info?: { version?: string } }).info?.version;
      } catch {
        problem("protocol", `${tag}'s ${schemaAsset} is not JSON`);
        return { problems, notes };
      }
      if (protocol !== lock.protocol) {
        problem("protocol", `\`protocol\` is ${lock.protocol}, but ${tag}'s ${schemaAsset} has ${protocol ?? "no version"}`);
      }
    }
  } catch (e) {
    skipped(problems, notes, { file: lockPath, rule: "earful-lock.network", message: `cannot reach the release ${tag}: ${(e as Error).message}` });
  }
  return { problems, notes };
}

if (import.meta.main) {
  const { repoRoot } = await import("../lib/repo.ts");
  const { reportTool } = await import("../lib/tools.ts");
  const { problems, notes } = await checkEarfulLock(repoRoot, { online: true });
  reportTool("earful-lock-verify", problems, notes);
}
