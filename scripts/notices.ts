// Third-party notices for Earful's release tarballs (add-repo-foundation task 4.5, design 5; ADR 0005, 0017).
//
//   node scripts/notices.ts gen     write modules/earful/THIRD-PARTY-NOTICES        (`just notices-gen`)
//   node scripts/notices.ts check   fail when that file differs from what gen writes (`just notices-check`)
//
// The file covers what the release binaries contain besides Earful's own code:
// - the Rust crates of the release builds (the service, `earful`, with its default features and the engine worker,
//   `earful-transcribe`, with `vulkan` too, on the released Linux targets), from the
//   crates' own licence files through cargo-about (modules/earful/about.toml), offline. Crates are named without
//   versions, so a version bump changes the file only when a licence text changes;
// - AWS-LC (aws-lc-sys, aws-lc-rs), whose combined licence files cargo-about cannot split: written out verbatim, with
//   the jitterentropy and fiat-crypto files it compiles in;
// - transcribe.cpp and what it vendors (ggml, miniz, the Silero VAD code), which transcribe-cpp-sys bundles and
//   builds, with the one file under other terms that the build compiles (ggml-cpu's YaRN code);
// - the Vulkan headers whose C++ wrapper the Vulkan build compiles in;
// - LLVM's libc++, libc++abi and libunwind and zig's compiler-rt, which zig links statically (scripts/release.ts);
// - the Rust standard library: its in-tree notices (the toolchain's COPYRIGHT-library.html) and the MIT licence files
//   of the crates.io crates it links on Linux, at the versions of its own Cargo.lock (rust-src), fetched by cargo.
// Not covered, because nothing of it is in the binaries: glibc (linked dynamically; the startup files zig links
// carry the FSF's linking exception) and the models, which Earful downloads (the Silero VAD model, Whisper).
//
// Every text comes from a pinned source (Cargo.lock, flake.lock, rust-toolchain.toml), so the same commit always
// gives the same file, and nothing in it depends on this machine. A licence template that was never filled in
// (`<year>`, `<owner>`, the ISC licence naming its own author) fails the check.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatProblem, repoRoot } from "./lib/repo.ts";
import { reportTool, run, skipped } from "./lib/tools.ts";
import type { ToolProblem } from "./lib/tools.ts";

/** The file, committed and packed into every Earful tarball next to LICENSE. */
export const noticesPath = "modules/earful/THIRD-PARTY-NOTICES";
const manifest = "modules/earful/Cargo.toml";
/** The packages a release ships, each with the features its release builds turn on (the service links no engine,
 * isolate-speech-engine task 4.4). */
const crateManifests: { manifest: string; features: string[] }[] = [
  { manifest: "modules/earful/crates/earful/Cargo.toml", features: [] },
  { manifest: "modules/earful/crates/earful-transcribe/Cargo.toml", features: ["vulkan"] },
];
const aboutConfig = "modules/earful/about.toml";

/** Crates whose notices are written out by hand below, so cargo-about's listing leaves them out. */
export const byHand = ["aws-lc-sys", "aws-lc-rs"];

/** The crates.io crates the Rust standard library links into a Linux binary (its Cargo.lock has more, for other
 * targets and its tests). */
export const stdCrates = ["addr2line", "adler2", "cfg-if", "gimli", "hashbrown", "libc", "memchr", "miniz_oxide", "object", "rustc-demangle"];

/** The licence files transcribe-cpp-sys ships that the notices write out, by component. */
const engineFiles = [
  { file: "transcribe.cpp: LICENSE", path: "LICENSE" },
  { file: "ggml: ggml/LICENSE", path: "ggml/LICENSE" },
  { file: "miniz: src/third_party/miniz/LICENSE", path: "src/third_party/miniz/LICENSE" },
  { file: "Silero VAD (the segmentation code): src/third_party/silero_vad/LICENSE", path: "src/third_party/silero_vad/LICENSE" },
];
/** Files in transcribe-cpp-sys that are copies of `engineFiles`: the Rust binding's LICENSE, and the collected texts. */
const engineCopy = "bindings/rust/sys/LICENSE";
const engineCollected = "THIRD-PARTY-LICENSES.md";
const licenceName = /^(licen[cs]e|copying|notice|third-party-licen[cs]es)([.-].*)?$/i;

function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    return e.isDirectory() ? filesUnder(dir, rel) : [rel];
  });
}

/**
 * The licence texts of transcribe.cpp and what it vendors, from transcribe-cpp-sys's sources (`dir`). Every licence
 * file the crate ships must be one of them or a copy of them; a new one stops the generation, so it is never left out.
 */
export function engineNotices(dir: string): { file: string; text: string }[] {
  const engine = engineFiles.map((e) => ({ file: e.file, text: readFileSync(join(dir, e.path), "utf8") }));
  const flat = (t: string) => t.split(/\s+/).filter(Boolean).join(" ");
  const known = new Set(engine.map((e) => flat(e.text)));
  for (const f of filesUnder(dir).filter((f) => licenceName.test(f.split("/").pop()!)).sort()) {
    if (engineFiles.some((e) => e.path === f)) continue;
    const text = readFileSync(join(dir, f), "utf8");
    if (f === engineCopy && known.has(flat(text))) continue;
    if (f === engineCollected) {
      const sections = text.split(/^## /m).slice(1);
      const blocks = sections.map((sec) => [...sec.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => flat(m[1])));
      if (sections.length && blocks.every((b) => b.length && b.every((t) => known.has(t)))) continue;
    }
    throw new Error(`transcribe-cpp-sys ships ${f}, which the notices do not carry; add it to engineFiles in scripts/notices.ts`);
  }
  return engine;
}

/**
 * cargo-about's warnings, each a problem. A clarification it cannot apply (a checksum that no longer matches) is only
 * a warning to it, even with --fail, after which it picks a licence file itself; so any warning fails closed.
 */
export function aboutWarnings(stderr: string): ToolProblem[] {
  return stderr
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .filter((l) => /\[(WARN|ERROR)\]/.test(l))
    .map((l) => ({
      file: aboutConfig,
      rule: "notices.clarify",
      message: `cargo-about: ${l.replace(/^.*?\[(WARN|ERROR)\]\s*/, "").trim()}; a pinned licence file changed, so read it and update the clarification`,
    }));
}

/** cargo-about's JSON output, the parts used here. */
export interface AboutJson {
  licenses: { name: string; id: string; text: string; source_path?: string | null; used_by: { crate: { name: string; version: string } }[] }[];
}

/** cargo-about's output for several packages as one: a licence text both carry is listed once, with both's crates. */
export function mergeAbout(...runs: AboutJson[]): AboutJson {
  const merged = new Map<string, AboutJson["licenses"][number]>();
  for (const l of runs.flatMap((r) => r.licenses)) {
    const key = `${l.id}\0${l.name}\0${l.text}`;
    const seen = merged.get(key);
    if (seen) seen.used_by = [...seen.used_by, ...l.used_by];
    else merged.set(key, { ...l, used_by: [...l.used_by] });
  }
  return { licenses: [...merged.values()] };
}

/** One licence text and the crates (by name) that carry it. */
export interface CrateLicense {
  name: string;
  id: string;
  text: string;
  crates: string[];
}

/** What the notices are made of; `generate` reads it from the sources, tests pass their own. */
export interface NoticeInputs {
  crates: CrateLicense[];
  /** The licence files of transcribe.cpp and what it vendors, as transcribe-cpp-sys bundles them. */
  engine: { file: string; text: string }[];
  /** The notice in ggml-cpu's ops.cpp for the YaRN code. */
  yarn: string;
  /** The copyright and licence lines of the Vulkan headers. */
  vulkan: string;
  /** AWS-LC's licence files, verbatim. */
  awsLc: { file: string; text: string }[];
  /** The licences of the LLVM runtime libraries zig links. */
  llvm: { name: string; text: string }[];
  rustStd: {
    inTree: InTreeNotice[];
    crates: { name: string; texts: string[] }[];
    /** Full texts of the licences the in-tree notices name, other than Apache-2.0 and MIT. */
    licenses: { id: string; text: string }[];
  };
}

export interface InTreeNotice {
  path: string;
  license: string;
  copyright: string[];
}

const rule = "=".repeat(100);

/** The MIT licence's permission notice, for the components below whose files give only a copyright line. */
const mitPermission = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of
the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.`;

function section(n: number, title: string, body: string): string {
  return `${rule}\n${n}. ${title}\n${rule}\n\n${body.trim()}\n`;
}

const part = (name: string, text: string) => `~~~~ ${name} ~~~~\n\n${text.trim()}`;

function renderCrates(list: CrateLicense[]): string {
  return list
    .map((l) => `---- ${l.name} (${l.id}) ----\n\nUsed by:\n${l.crates.map((c) => `  - ${c} (https://crates.io/crates/${c})`).join("\n")}\n\n${l.text.trim()}`)
    .join("\n\n");
}

/** The notices file for `i`. */
export function renderNotices(i: NoticeInputs): string {
  const titles = [
    "transcribe.cpp, ggml, miniz and Silero VAD (vendored in transcribe-cpp-sys)",
    "AWS-LC (vendored in aws-lc-sys; rustls's cryptography through aws-lc-rs)",
    "Vulkan headers (in the Vulkan worker build, libexec/earful-transcribe-vulkan)",
    "LLVM libc++, libc++abi and libunwind (linked statically by zig)",
    "zig's compiler-rt (linked statically by zig)",
    "The Rust standard library",
    "Rust crates",
  ];
  const head = `Third-party notices for Earful

Earful is licensed under the Apache License 2.0 (LICENSE, next to this file). The programs in this release also
contain the software listed below, under the licences given here.

This file is generated by \`just notices-gen\` from the pinned sources (modules/earful/Cargo.lock and the build
tools in flake.lock); do not edit it.

Not part of this release: the models. Earful downloads them when you install one: Whisper models (MIT) and the
Silero VAD model ggml-silero-v6.2.0.bin (MIT), from Hugging Face. Their licences come with their downloads.

Contents
${titles.map((t, n) => `  ${n + 1}. ${t}`).join("\n")}
`;
  const std = i.rustStd;
  const inTree = std.inTree.map((e) => `  ${e.path}: ${e.license}\n${e.copyright.map((c) => `    Copyright: ${c}`).join("\n")}`).join("\n");
  const stdBody = [
    "The Rust standard library is licensed under the Apache License 2.0 or the MIT licence, at your option; it is\nused here under the MIT licence, except where noted. Its in-tree notices:",
    inTree,
    `Copyright (c) The Rust Project Developers\n\n${mitPermission}`,
    ...std.licenses.map((l) => part(`${l.id} (copyright as listed above)`, l.text)),
    "The crates it is built from that end up in the program, with their own notices (the MIT licence where they\noffer a choice):",
    ...std.crates.map((c) => part(c.name, c.texts.join("\n\n"))),
  ].join("\n\n");
  const sections = [
    section(1, titles[0], `${i.engine.map((f) => part(f.file, f.text)).join("\n\n")}\n\nggml's CPU backend (ggml-cpu/ops.cpp) also holds code under this notice:\n\n${i.yarn.trim()}\n\n${mitPermission}`),
    section(2, titles[1], i.awsLc.map((f) => part(f.file, f.text)).join("\n\n")),
    section(3, titles[2], `${i.vulkan.trim()}\n\nUsed under the MIT licence:\n\n${mitPermission}`),
    section(4, titles[3], `The parts under the Apache License 2.0 with LLVM Exceptions need no notice in compiled form; older parts are\nalso under the University of Illinois/NCSA and MIT licences below.\n\n${i.llvm.map((l) => part(l.name, l.text)).join("\n\n")}`),
    section(5, titles[4], `The MIT License (Expat)\n\nCopyright (c) Zig contributors\n\n${mitPermission}`),
    section(6, titles[5], stdBody),
    section(7, titles[6], renderCrates(i.crates)),
  ];
  // LF only (.gitattributes): some crates' licence files have CRLF endings.
  return [head, ...sections].join("\n").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "\n");
}

/**
 * cargo-about's licences without `skip`'s crates, each with its crates by name (sorted, once). Ordered by licence,
 * then the most crates first, then by the crates' names: cargo-about's own order of texts of one licence differs
 * between x86_64 and aarch64, and the notices must be the same on both.
 */
export function crateLicenses(about: AboutJson, skip: string[]): CrateLicense[] {
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return about.licenses
    .map((l) => ({ name: l.name, id: l.id, text: l.text, crates: [...new Set(l.used_by.map((u) => u.crate.name).filter((n) => !skip.includes(n)))].sort() }))
    .filter((l) => l.crates.length > 0)
    .sort((a, b) => by(a.id, b.id) || b.crates.length - a.crates.length || by(a.crates.join("\0"), b.crates.join("\0")) || by(a.text, b.text));
}

/** Lines that are a licence template never filled in. The Apache licence's appendix (`[yyyy]`) is part of its text. */
const placeholders = /<year>|<owner>|<copyright holders?>|<name of author>|\[year\]|\[fullname\]|Internet Systems Consortium/;

export function placeholderProblems(text: string): ToolProblem[] {
  return text.split("\n").flatMap((line, n) =>
    placeholders.test(line)
      ? [{ file: noticesPath, line: n + 1, rule: "notices.placeholder", message: `a licence template that was never filled in (${line.trim()}); write the crate's real notice out (byHand in scripts/notices.ts)` }]
      : [],
  );
}

/** The strings of the TOML array `key = [ ... ]` (comments allowed). */
export function licenceList(toml: string, key: string): string[] {
  const body = toml.match(new RegExp(`^${key}\\s*=\\s*\\[([^\\]]*)\\]`, "m"))?.[1] ?? "";
  return [...body.replace(/#.*$/gm, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** about.toml must accept exactly the licences deny.toml allows (deps-check is what refuses the others). */
export function acceptedProblems(aboutToml: string, denyToml: string): ToolProblem[] {
  const accepted = new Set(licenceList(aboutToml, "accepted"));
  const allowed = new Set(licenceList(denyToml, "allow"));
  const extra = [...accepted].filter((l) => !allowed.has(l));
  const missing = [...allowed].filter((l) => !accepted.has(l));
  if (!extra.length && !missing.length) return [];
  return [{ file: aboutConfig, rule: "notices.accepted", message: `accepted must equal deny.toml's allow list: not allowed ${extra.join(", ") || "none"}; missing ${missing.join(", ") || "none"}` }];
}

const entities: Record<string, string> = { "&#34;": '"', "&#39;": "'", "&quot;": '"', "&lt;": "<", "&gt;": ">", "&amp;": "&" };
const decode = (s: string) => s.replace(/&#34;|&#39;|&quot;|&lt;|&gt;|&amp;/g, (e) => entities[e]);

/** The in-tree entries of the Rust toolchain's COPYRIGHT-library.html: path, licence, copyright lines. */
export function inTreeNotices(html: string): InTreeNotice[] {
  const inTree = html.split('id="out-of-tree-dependencies"')[0];
  const out: InTreeNotice[] = [];
  for (const block of inTree.split("<b>File/Directory:</b>").slice(1)) {
    const path = decode(block.match(/<code>([^<]*)<\/code>/)?.[1] ?? "").trim();
    const license = decode(block.match(/<b>License:<\/b>\s*([^<]+)/)?.[1] ?? "").trim();
    const copyright = [...block.matchAll(/<b>Copyright:<\/b>\s*([^<]+)/g)].map((m) => decode(m[1]).trim());
    if (path && license) out.push({ path, license, copyright });
  }
  return out;
}

/** Each std crate's MIT licence file (`LICENSE-MIT`, `LICENSE-MIT.md`), with its copyright line; every one offers
 * MIT. `files` maps a crate to its files' names and a reader. */
export function stdCrateNotices(files: Map<string, { names: string[]; read: (file: string) => string }>, names: string[]): { name: string; texts: string[] }[] {
  return [...names].sort().map((name) => {
    const crate = files.get(name);
    const mit = crate?.names.filter((f) => /^LICENSE-MIT(\.md|\.txt)?$/i.test(f)).sort() ?? [];
    if (!crate || !mit.length) throw new Error(`the standard library's crate ${name} has no LICENSE-MIT; check its licence and update scripts/notices.ts`);
    return { name, texts: mit.map((f) => crate.read(f)) };
  });
}

/** zig's lib folder from `zig env` (ZON since zig 0.14, JSON before). */
export function zigLibDir(env: string): string | undefined {
  return env.match(/\.lib_dir\s*=\s*"([^"]+)"/)?.[1] ?? env.match(/"lib_dir"\s*:\s*"([^"]+)"/)?.[1];
}

/** The leading `//` comment of a source file, without the markers and trailing empty lines. */
export function headerComment(text: string): string {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*\/\/ ?(.*)$/);
    if (!m) break;
    lines.push(m[1].trimEnd());
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

/** The leading `/* ... *\/` comment of a source file, without the markers. */
export function blockComment(text: string): string {
  const body = text.match(/^\s*\/\*([\s\S]*?)\*\//)?.[1] ?? "";
  return body
    .split("\n")
    .map((l) => l.replace(/^\s*\* ?/, "").trimEnd())
    .join("\n")
    .trim();
}

/** The one line of `text` that matches `re`, trimmed; throws naming `file` when there is none. */
export function lineWith(text: string, re: RegExp, file: string): string {
  const line = text.split("\n").find((l) => re.test(l));
  if (line === undefined) throw new Error(`${file} has no line matching ${re}; check its licence and update scripts/notices.ts`);
  return line.trim();
}

interface Generated {
  text?: string;
  problems: ToolProblem[];
  /** Steps skipped locally, such as a tool the manual setup lacks (a problem in CI). */
  notes?: string[];
}

type Package = { name: string; version: string; manifest_path: string };

/** Reads every source and renders the notices; a missing tool or source is a problem. */
export function generate(root: string): Generated {
  const problems: ToolProblem[] = [...acceptedProblems(readFileSync(join(root, aboutConfig), "utf8"), readFileSync(join(root, "deny.toml"), "utf8"))];
  const notes: string[] = [];
  const tool = (cmd: string, args: string[], what: string): string | undefined => {
    const r = run(cmd, args, { cwd: root });
    if (r.status === 0) return r.stdout;
    const problem = { file: manifest, rule: "notices.tool", message: `${what} failed; run it in the dev shell (nix develop)`, output: r.output };
    if (r.status === 127) skipped(problems, notes, problem);
    else problems.push(problem);
    return undefined;
  };
  const about = (args: string[], what: string): AboutJson | undefined => {
    const r = run("cargo", ["about", "generate", "--fail", "--format", "json", "-c", aboutConfig, ...args], { cwd: root });
    if (r.status !== 0) {
      const problem = { file: manifest, rule: "notices.tool", message: `${what} failed; run it in the dev shell (nix develop)`, output: r.output };
      if (r.status === 127) skipped(problems, notes, problem);
      else problems.push(problem);
      return undefined;
    }
    const warnings = aboutWarnings(r.output.slice(r.stdout.length));
    if (warnings.length) {
      problems.push(...warnings);
      return undefined;
    }
    return JSON.parse(r.stdout) as AboutJson;
  };
  // cargo-about reads the crates' sources offline; fetch them first (a no-op once they are there).
  if (tool("cargo", ["fetch", "--locked", "--manifest-path", manifest], "cargo fetch") === undefined) return { problems, notes };
  const runs = crateManifests.map(({ manifest: m, features }) =>
    about(["--frozen", "-m", m, ...(features.length ? ["--features", features.join(",")] : [])], `cargo about generate (${m})`));
  const crates = runs.every((r) => r !== undefined) ? mergeAbout(...(runs as AboutJson[])) : undefined;
  const meta = tool("cargo", ["metadata", "--format-version", "1", "--frozen", "--manifest-path", manifest], "cargo metadata");
  const zigEnv = tool("zig", ["env"], "zig env");
  const vulkanInclude = tool("pkg-config", ["--variable=includedir", "vulkan"], "pkg-config vulkan");
  const sysroot = tool("rustc", ["--print", "sysroot"], "rustc --print sysroot")?.trim();
  if (crates === undefined || meta === undefined || zigEnv === undefined || vulkanInclude === undefined || sysroot === undefined) return { problems, notes };
  try {
    // The std crates at the versions of std's own Cargo.lock, in a throwaway workspace cargo-about can read.
    const stdLock = readFileSync(join(sysroot, "lib/rustlib/src/rust/library/Cargo.lock"), "utf8");
    const versions = new Map([...stdLock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]));
    const stdDir = join(root, "target", "notices-std");
    mkdirSync(join(stdDir, "src"), { recursive: true });
    const deps = stdCrates.map((c) => {
      const v = versions.get(c);
      if (!v) throw new Error(`the standard library's Cargo.lock has no ${c}; update stdCrates in scripts/notices.ts`);
      return `${c} = { version = "=${v}", default-features = false }`;
    });
    writeFileSync(join(stdDir, "Cargo.toml"), `[package]\nname = "notices-std"\nversion = "0.0.0"\nedition = "2024"\npublish = false\n\n[dependencies]\n${deps.join("\n")}\n\n[workspace]\n`);
    writeFileSync(join(stdDir, "src/lib.rs"), "");
    const stdMeta = tool("cargo", ["metadata", "--format-version", "1", "--manifest-path", join(stdDir, "Cargo.toml")], "cargo metadata (the standard library's crates)");
    if (stdMeta === undefined) return { problems, notes };
    const stdFiles = new Map(
      (JSON.parse(stdMeta) as { packages: Package[] }).packages.map((p) => {
        const dir = join(p.manifest_path, "..");
        return [p.name, { names: readdirSync(dir), read: (f: string) => readFileSync(join(dir, f), "utf8") }] as const;
      }),
    );

    const packages = (JSON.parse(meta) as { packages: Package[] }).packages;
    const dirOf = (name: string): string => {
      const p = packages.find((x) => x.name === name);
      if (!p) throw new Error(`${name} is not in modules/earful/Cargo.lock`);
      return join(p.manifest_path, "..");
    };
    const engineDir = dirOf("transcribe-cpp-sys");
    const awsSys = dirOf("aws-lc-sys");
    const zigLib = zigLibDir(zigEnv);
    if (!zigLib) throw new Error("`zig env` names no lib_dir");
    const vulkan = headerComment(readFileSync(join(vulkanInclude.trim(), "vulkan/vulkan.hpp"), "utf8"));
    if (!/Copyright/.test(vulkan)) throw new Error("vulkan/vulkan.hpp starts with no copyright comment");
    const jitter = blockComment(readFileSync(join(awsSys, "aws-lc/third_party/jitterentropy/jitterentropy-library/jitterentropy.h"), "utf8"));
    if (!/Copyright Stephan Mueller/.test(jitter)) throw new Error("aws-lc-sys's jitterentropy.h starts with no Stephan Mueller copyright");
    const awsLicense = readFileSync(join(awsSys, "LICENSE"), "utf8");
    for (const holder of ["Amazon.com", "Google Inc.", "The OpenSSL Project", "Eric Young", "Stephan Mueller", "fiat-crypto authors"]) {
      if (!awsLicense.includes(holder)) throw new Error(`aws-lc-sys's LICENSE no longer names ${holder}; check its notices and update scripts/notices.ts`);
    }
    const html = readFileSync(join(sysroot, "share/doc/rust/COPYRIGHT-library.html"), "utf8");
    const inTree = inTreeNotices(html);
    const otherIds = [...new Set(inTree.flatMap((e) => e.license.split(/\s+(?:OR|AND|WITH)\s+|[()]/)).map((s) => s.trim()).filter((s) => s && !["Apache-2.0", "MIT", "LLVM-exception"].includes(s)))].sort();
    const inputs: NoticeInputs = {
      crates: crateLicenses(crates, byHand),
      engine: engineNotices(engineDir),
      yarn: lineWith(readFileSync(join(engineDir, "ggml/src/ggml-cpu/ops.cpp"), "utf8"), /MIT licensed\. Copyright/, "transcribe-cpp-sys/ggml/src/ggml-cpu/ops.cpp"),
      vulkan,
      awsLc: [
        { file: "aws-lc-sys: LICENSE", text: awsLicense },
        { file: "aws-lc-sys: aws-lc/third_party/fiat/LICENSE", text: readFileSync(join(awsSys, "aws-lc/third_party/fiat/LICENSE"), "utf8") },
        { file: "aws-lc-sys: aws-lc/third_party/jitterentropy (the notice in jitterentropy.h)", text: jitter },
        { file: "aws-lc-rs: LICENSE", text: readFileSync(join(dirOf("aws-lc-rs"), "LICENSE"), "utf8") },
      ],
      llvm: ["libcxx", "libcxxabi", "libunwind"].map((dir, n) => ({
        name: ["libc++", "libc++abi", "libunwind"][n],
        text: readFileSync(join(zigLib, dir, "LICENSE.TXT"), "utf8"),
      })),
      rustStd: {
        inTree,
        crates: stdCrateNotices(stdFiles, stdCrates),
        // The toolchain ships SPDX templates; the copyright lines are the in-tree entries' own, listed above them.
        licenses: otherIds.map((id) => ({ id, text: readFileSync(join(sysroot, "share/doc/rust/licenses", `${id}.txt`), "utf8").replace(/^Copyright \(c\) <year> <owner>\.?[ \t]*\n+/m, "") })),
      },
    };
    return { text: renderNotices(inputs), problems, notes };
  } catch (err) {
    problems.push({ file: noticesPath, rule: "notices.source", message: (err as Error).message });
    return { problems, notes };
  }
}

/** Problems with the committed notices: a template placeholder, a missing file, or one that differs from what `gen`
 * writes (the first differing line). */
export function checkNotices(root: string, gen: (root: string) => Generated = generate, notes: string[] = []): ToolProblem[] {
  const g = gen(root);
  notes.push(...(g.notes ?? []));
  if (g.text === undefined) return g.problems;
  const problems = [...g.problems, ...placeholderProblems(g.text)];
  const file = join(root, noticesPath);
  if (!existsSync(file)) return [...problems, { file: noticesPath, rule: "notices.missing", message: "the file is missing; run `just notices-gen` and commit it" }];
  const have = readFileSync(file, "utf8");
  if (have === g.text) return problems;
  const a = have.split("\n");
  const b = g.text.split("\n");
  let line = 0;
  while (line < a.length && a[line] === b[line]) line++;
  // The differing lines, so a check on another machine (CI's aarch64 pack) shows what it generated.
  let end = 0;
  while (end < a.length - line && end < b.length - line && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const cut = (lines: string[], sign: string) => {
    const shown = lines.slice(0, 20).map((l) => `${sign} ${l}`);
    return lines.length > 20 ? [...shown, `${sign} … ${lines.length - 20} more lines`] : shown;
  };
  const diff = [...cut(a.slice(line, a.length - end), "-"), ...cut(b.slice(line, b.length - end), "+")].join("\n");
  return [...problems, { file: noticesPath, line: line + 1, rule: "notices.stale", message: `differs from what the crates and build tools give; run \`just notices-gen\` and commit it:\n${diff}` }];
}

if (import.meta.main) {
  const [cmd] = process.argv.slice(2);
  if (cmd === "gen") {
    const g = generate(repoRoot);
    const problems = [...g.problems, ...(g.text === undefined ? [] : placeholderProblems(g.text))];
    if (g.text === undefined || problems.length) {
      for (const n of g.notes ?? []) console.error(n);
      for (const p of problems) {
        if (p.output) console.error(p.output.trimEnd());
        console.error(formatProblem(p));
      }
      process.exit(1);
    }
    writeFileSync(join(repoRoot, noticesPath), g.text);
    console.log(`notices: wrote ${noticesPath}`);
  } else if (cmd === "check") {
    const notes: string[] = [];
    const problems = checkNotices(repoRoot, generate, notes);
    reportTool("notices-check", problems, notes);
  } else {
    console.error("usage: node scripts/notices.ts gen | check");
    process.exit(2);
  }
}
