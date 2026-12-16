// The model cache for `just model-test` (add-repo-foundation design 2h, add-voice-dictation design 16).
//
//   node scripts/model-cache.ts fetch <models.json>   download each listed model once, verify it, print the folder
//
// Models go to $XDG_CACHE_HOME/earful-test-models/, which `just model-test` points at .dev/cache/ (design 2i) and CI
// caches. Each model is checked against its SHA-256 on every run: a download goes to `<name>.partial` and is renamed
// only when its checksum matches; a cached file that no longer matches is downloaded again.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface TestModel {
  /** The file name in the cache. */
  name: string;
  /** An immutable URL: a pinned revision, never a branch. */
  url: string;
  sha256: string;
  size: number;
}

export const cacheFolder = "earful-test-models";

/** The list in models.json, checked for the fields each entry needs. */
export function readModels(file: string): TestModel[] {
  const list = JSON.parse(readFileSync(file, "utf8")) as { models?: unknown };
  if (!Array.isArray(list.models)) throw new Error(`${file}: expected {"models": [...]}`);
  return list.models.map((m: Partial<TestModel>, i: number) => {
    if (typeof m.name !== "string" || !/^[A-Za-z0-9._-]+$/.test(m.name)) throw new Error(`${file}: model ${i}: name must be a plain file name`);
    if (typeof m.url !== "string" || !m.url.startsWith("https://")) throw new Error(`${file}: ${m.name}: url must be https`);
    if (typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error(`${file}: ${m.name}: sha256 must be 64 hex digits`);
    if (typeof m.size !== "number") throw new Error(`${file}: ${m.name}: size must be a number`);
    return m as TestModel;
  });
}

async function sha256(file: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/**
 * Makes sure each model is in `dir` with its checksum. Returns what it did per model; throws on a download that does
 * not match, naming the model and both checksums, and leaves nothing of it behind.
 */
export async function fetchModels(models: TestModel[], dir: string, log: (s: string) => void = () => {}): Promise<string[]> {
  mkdirSync(dir, { recursive: true });
  const done: string[] = [];
  for (const m of models) {
    const file = join(dir, m.name);
    if (existsSync(file)) {
      if (statSync(file).size === m.size && (await sha256(file)) === m.sha256) {
        done.push(`${m.name}: cached`);
        continue;
      }
      log(`${m.name}: cached file does not match its checksum; downloading it again`);
      rmSync(file);
    }
    const partial = `${file}.partial`;
    log(`${m.name}: downloading ${m.url}`);
    const res = await fetch(m.url, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`${m.name}: download failed: HTTP ${res.status} from ${m.url}`);
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), createWriteStream(partial));
      const size = statSync(partial).size;
      if (size !== m.size) throw new Error(`${m.name}: size mismatch: expected ${m.size} bytes, got ${size}; the download was deleted`);
      const got = await sha256(partial);
      if (got !== m.sha256) throw new Error(`${m.name}: checksum mismatch: expected ${m.sha256}, got ${got}; the download was deleted`);
      renameSync(partial, file);
    } finally {
      rmSync(partial, { force: true });
    }
    done.push(`${m.name}: downloaded`);
  }
  return done;
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] !== "fetch" || argv.length !== 2) {
    console.error("usage: node scripts/model-cache.ts fetch <models.json>");
    return 2;
  }
  const cache = process.env.XDG_CACHE_HOME;
  if (!cache) {
    console.error("XDG_CACHE_HOME is not set; run this through `just model-test`, which points it at .dev/cache");
    return 2;
  }
  const dir = join(cache, cacheFolder);
  try {
    for (const line of await fetchModels(readModels(argv[1]), dir, (s) => console.log(s))) console.log(line);
  } catch (e) {
    console.error(`model-cache: ${(e as Error).message}`);
    return 1;
  }
  console.log(dir);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
