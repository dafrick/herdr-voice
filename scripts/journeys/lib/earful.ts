// Earful in test mode for journeys (ADR 0021, add-voice-dictation design 16): the real service, built from this
// commit with the `test-mode` feature (`just earful-test-mode-build`), started with a test script per path, so the
// microphone and the model are scripted and everything else is real. The script format is Earful's published
// interface, documented on `Script` in modules/earful/crates/earful-script/src/lib.rs.
//
// It runs in the window's environment (the sandbox's XDG folders and PATH, scripts/journeys/lib/herdr.ts) with the
// sandbox core's HC_SESSION, so the mod's `earful service connect` finds it and its herdr-terminal sink pastes into
// the sandbox's terminals, never the person's. `stop()` stops it; the herdr fixture's reaper also stops anything
// left with the sandbox's HC_SESSION.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";
import { repoRoot } from "../../lib/repo.ts";
import { waitMs } from "./herdr.ts";
import type { Herdr } from "./herdr.ts";

/** Whether `child` has exited, with a code or by a signal (which leaves `exitCode` null). */
export function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Waits for `child` to exit, up to `waitMs`; whether it has. */
export async function untilExit(child: ChildProcess): Promise<boolean> {
  if (!exited(child)) await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, waitMs).unref())]);
  return exited(child);
}

/** Where `just earful-test-mode-build` puts the test-mode binary and its worker; `EARFUL_JOURNEY_BIN` overrides it. */
export function earfulBinDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.EARFUL_JOURNEY_BIN_DIR || join(repoRoot, "modules/earful/target/journey");
}

/** Where a sandbox's test script is: the window's `EARFUL_TEST_SCRIPT` names it, so a service it starts reads it. */
export function scriptPath(root: string): string {
  return join(root, "earful", "script.json");
}

/** A model of a script's own catalogue (`ScriptModel` in Earful's earful-script crate). */
export interface ScriptModel {
  id: string;
  url: string;
  sha256: string;
  size_bytes: number;
  english_only?: boolean;
  vad?: boolean;
}

/** What `serveRelease` serves: an Earful release for the mod's installer, and model files. */
export interface Release {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  /** The test-mode build's version and protocol. */
  version: string;
  protocol: string;
  /** A lock file naming this release (`badChecksum` gives it a wrong SHA-256). */
  lock: { version: string; protocol: string; assets: Record<string, { url: string; sha256: string }> };
  /** A catalogue for the script's `models`: `base`, `tiny`, `small` and the voice activity model `silero`. */
  models: ScriptModel[];
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** A synthetic model file: `size` bytes that depend only on `id`. */
function modelBody(id: string, size: number): Buffer {
  const seed = createHash("sha256").update(id).digest();
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = seed[i % seed.length] ^ (i & 0xff);
  return out;
}

/** A transcription result, as in the test script. */
export type Transcript =
  | { result: "text"; text: string; delay_ms?: number; until?: string }
  | { result: "no_speech"; delay_ms?: number }
  | { result: "error"; detail: string; delay_ms?: number };

/** A test script without its `version`; paths are relative to the script's folder. */
export interface Script {
  models?: ScriptModel[];
  /** Whether `hello` lists `vulkan` among its backends, as an Earful with GPU support does; it still runs on the CPU. */
  gpu_support?: boolean;
  audio?:
    | { source: "silence" }
    // `until`: the end (`at_end`) waits for that gate, with silence meanwhile (`release`).
    // `holds`: the audio pauses `at_ms` into the file until gate `until` opens, so the meter holds still for a
    // screenshot while the levels before it moved (`Earful.held` waits for one).
    | { source: "wav"; path: string; at_end?: "silence" | "stop" | "lost"; device?: string; until?: string; holds?: { at_ms: number; until: string }[] }
    | { source: "none" }
    | { source: "unavailable"; device: string };
  /** Several input devices, each a steady tone at `level` (0 silence, 1 full scale), in place of `audio`. */
  devices?: { name: string; default?: boolean; level?: number }[];
  /** How long opening the microphone takes, in ms: a dictation shows `starting` that long. */
  open_delay_ms?: number;
  /** A gate: opening the microphone waits until this file (in the script's folder) exists; see `release`. */
  open_until?: string;
  transcripts?: Transcript[];
  clipboard?: { to: "system" } | { to: "file"; path: string } | { to: "unavailable" } | { to: "panics" };
  /**
   * A GPU speech engine worker, which a test-mode Earful tries first (Earful's `gpu_worker`): `devices` lets it pass
   * the probe, `faults` makes it crash (`{at: "run", fault: "abort"}`), and `start_until` holds its start until that
   * gate opens. Give `gpu_support` too, so `hello` lists the GPU.
   */
  gpu_worker?: {
    devices: { kind: string; name: string; description: string }[];
    faults?: WorkerFault[];
    start_until?: string;
  };
  /**
   * The CPU speech engine worker's cues (Earful's `worker`): `faults` makes it crash (`{at: "run", fault: "abort"}`),
   * and a fault's `unless` gate, once released, lets the next worker through.
   */
  worker?: { faults?: WorkerFault[]; start_until?: string };
}

/** A fault of a test-mode speech engine worker, at its step; skipped once the gate `unless` is released. */
export type WorkerFault = { at: "start" | "load" | "run" | "shutdown"; fault: "abort" | "hang" | "exit"; unless?: string };

/** A tone as a 16 kHz mono WAV: steady levels, so the meter holds still and screenshots settle. Synthetic. */
export function toneWav(seconds: number, amplitude = 0.3, hz = 220): Buffer {
  return wav(Array.from({ length: 16_000 * seconds }, (_, i) => Math.sin((2 * Math.PI * hz * i) / 16_000) * amplitude));
}

/**
 * Synthetic "speech" for the meter: a 220 Hz tone whose every 100 ms (one level window, 22 whole cycles, so its RMS
 * is exact) is at the meter level given, 0 to 0.95, a full-scale sine (level = (dBFS + 60) / 60, as Earful's meter reads it). With
 * `holds` in the script, the meter shows these levels moving, yet still for each screenshot.
 */
export function speechWav(levels: number[], hz = 220): Buffer {
  const window = 1600;
  const samples: number[] = [];
  for (const level of levels) {
    const peak = level <= 0 ? 0 : Math.min(1, 10 ** (3 * (Math.min(1, level) - 1)) * Math.SQRT2);
    for (let i = 0; i < window; i++) samples.push(Math.sin((2 * Math.PI * hz * i) / 16_000) * peak);
  }
  return wav(samples);
}

/** Samples from -1 to 1 as a 16 kHz mono 16-bit WAV. */
function wav(samples: number[]): Buffer {
  const rate = 16_000;
  const data = Buffer.alloc(samples.length * 2);
  for (const [i, v] of samples.entries()) data.writeInt16LE(Math.round(v * 32767), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** The test script of the Earful `placeInstalledEarful` put in the data folder, beside the path's script. */
export function installedScriptPath(root: string, version: string): string {
  return join(root, "earful", `script-${version}.json`);
}

/**
 * Puts an Earful into the sandbox's data folder as setup installs it: `bin/<version>/earful`, made current. It is
 * this commit's test-mode build behind a wrapper that gives it a test script of its own, which makes it report
 * `version` (the script's `earful_version`), so it is real enough to run the service an update must stop. Until the
 * path fills that script in (`Earful.scriptInstalled`), it holds only the version.
 */
export function placeInstalledEarful(herdr: Herdr, version: string): void {
  const script = installedScriptPath(herdr.root, version);
  mkdirSync(join(herdr.root, "earful"), { recursive: true });
  writeFileSync(script, `${JSON.stringify({ version: 1, earful_version: version })}\n`);
  const bin = join(herdr.env.XDG_DATA_HOME!, "earful", "bin");
  mkdirSync(join(bin, version), { recursive: true });
  const file = join(bin, version, "earful");
  writeFileSync(file, `#!/bin/sh\nEARFUL_TEST_SCRIPT='${script}' exec '${join(earfulBinDir(), "earful")}' "$@"\n`);
  chmodSync(file, 0o755);
  symlinkSync(version, join(bin, "current"));
}

export class Earful {
  private readonly herdr: Herdr;
  private readonly dir: string;
  private child: ChildProcess | null = null;
  private server: Server | null = null;
  private log = "";
  private readonly givenUp = new Set<string>();

  constructor(herdr: Herdr) {
    this.herdr = herdr;
    this.dir = join(herdr.root, "earful");
  }

  /**
   * Opens a script's gate (`open_until`, a transcript's `until`): the state it holds ends. A journey takes the
   * step's screenshot while the gate is shut, then releases it, so the screenshot never races a delay.
   */
  release(gate: string): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, gate), "");
  }

  /** Shuts a gate `release` opened, so the next state it holds is held again (a second dictation of a path). */
  shut(gate: string): void {
    rmSync(join(this.dir, gate), { force: true });
  }

  /** The file the script's `{"to": "file"}` clipboard writes, for `clipboard()`. */
  get clipboardFile(): string {
    return join(this.dir, "clipboard.txt");
  }

  /** A tone WAV in the script's folder, named `tone.wav`, for `{"source": "wav", "path": "tone.wav"}`. */
  writeTone(seconds = 120): string {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "tone.wav"), toneWav(seconds));
    return "tone.wav";
  }

  /** A `speechWav` of `levels` in the script's folder, named `speech.wav`, for `{"source": "wav", "path": "speech.wav"}`. */
  writeSpeech(levels: number[]): string {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "speech.wav"), speechWav(levels));
    return "speech.wav";
  }

  /** Waits until the audio reached the hold whose gate is `gate` (Earful creates `<gate>.held` there). */
  async held(gate: string): Promise<void> {
    await this.herdr.waitFor(() => existsSync(join(this.dir, `${gate}.held`)), waitMs, `the audio to reach hold ${gate}`);
  }

  /**
   * Writes the path's test script without starting Earful: a service the mod starts (`earful service connect`, or
   * an Earful the mod installed) reads it through `EARFUL_TEST_SCRIPT`.
   */
  script(script: Script): string {
    mkdirSync(this.dir, { recursive: true });
    const file = scriptPath(this.herdr.root);
    writeFileSync(file, `${JSON.stringify({ version: 1, ...script }, null, 2)}\n`);
    return file;
  }

  /**
   * Gives the Earful `placeInstalledEarful` put in the data folder the path's script (write that first), with its
   * own `version`, so its service hears and says what the path's does.
   */
  scriptInstalled(version: string): void {
    const script = JSON.parse(readFileSync(scriptPath(this.herdr.root), "utf8")) as Record<string, unknown>;
    writeFileSync(installedScriptPath(this.herdr.root, version), `${JSON.stringify({ ...script, earful_version: version }, null, 2)}\n`);
  }

  /**
   * Serves, on a local fixture server, an Earful release made from the test-mode build (a tarball laid out as
   * `just earful-pack` lays out a real one) and the model files of `release.models`. Never a real release: the
   * lock it returns points only at this server. The models named in `hold` send half their file and then nothing
   * more, so a download stays under way until the client gives up (a cancel).
   */
  async serveRelease({ badChecksum = false, tarball: withTarball = true, hold = [] }: { badChecksum?: boolean; tarball?: boolean; hold?: string[] } = {}): Promise<Release> {
    const bin = join(earfulBinDir(), "earful");
    // `version` runs the worker's report, which needs a models folder: this journey's own, never the real one.
    const env = { ...process.env, XDG_DATA_HOME: join(this.dir, "version-data") };
    const v = JSON.parse(spawnSync(bin, ["version", "--json"], { encoding: "utf8", env }).stdout) as { version: string; protocol: string };
    const files = new Map<string, Buffer>();
    if (withTarball) {
      const stage = join(this.dir, "release");
      const top = `earful-${v.version}-linux-x86_64`;
      mkdirSync(join(stage, top), { recursive: true });
      copyFileSync(bin, join(stage, top, "earful"));
      chmodSync(join(stage, top, "earful"), 0o755);
      // The engine worker, where a release tarball has it (isolate-speech-engine design 9).
      mkdirSync(join(stage, top, "libexec"));
      copyFileSync(join(earfulBinDir(), "earful-transcribe"), join(stage, top, "libexec", "earful-transcribe"));
      chmodSync(join(stage, top, "libexec", "earful-transcribe"), 0o755);
      // Its hash, which the release layout requires (isolate-speech-engine design 5, "Pinned builds").
      const hash = createHash("sha256").update(readFileSync(join(stage, top, "libexec", "earful-transcribe"))).digest("hex");
      writeFileSync(join(stage, top, "libexec", "earful-transcribe.sha256"), `${hash}  earful-transcribe\n`);
      const tarball = join(this.dir, "earful.tar.gz");
      const tar = spawnSync("tar", ["-czf", tarball, "-C", stage, top], { encoding: "utf8" });
      if (tar.status !== 0) throw new Error(`tar: ${tar.stderr}`);
      files.set("/earful.tar.gz", readFileSync(tarball));
    }
    const sizes: [string, number, boolean][] = [["base", 300_000, false], ["tiny", 120_000, false], ["small", 500_000, false], ["silero", 40_000, true]];
    for (const [id, size] of sizes) files.set(`/models/${id}.bin`, modelBody(id, size));
    const server = createServer((req, res) => {
      const body = files.get(req.url ?? "");
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-length": body.length, "content-type": "application/octet-stream" });
      const held = hold.find((id) => req.url === `/models/${id}.bin`);
      if (held) {
        // Earful closing the request is how a cancel (`models.cancel`) shows here: `givenUpDownloads`.
        req.socket.on("close", () => {
          if (!res.writableEnded) this.givenUp.add(held);
        });
        res.write(body.subarray(0, body.length >> 1));
      } else res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    this.server = server;
    const address = server.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const sum = badChecksum || !withTarball ? "0".repeat(64) : sha256(files.get("/earful.tar.gz")!);
    const asset = { url: `${base}/earful.tar.gz`, sha256: sum };
    return {
      base,
      version: v.version,
      protocol: v.protocol,
      lock: { version: v.version, protocol: v.protocol, assets: { "linux-x86_64": asset, "linux-aarch64": asset } },
      models: sizes.map(([id, , vad]) => {
        const body = files.get(`/models/${id}.bin`)!;
        return { id, url: `${base}/models/${id}.bin`, sha256: sha256(body), size_bytes: body.length, ...(vad ? { vad: true } : {}) };
      }),
    };
  }

  /** Puts a script model's file into the sandbox's models folder, as if it had been installed. */
  installModel(model: ScriptModel): void {
    const dir = join(this.env().XDG_DATA_HOME!, "earful", "models");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `ggml-${model.id}.bin`), modelBody(model.id, model.size_bytes));
  }

  /**
   * Starts `earful serve --test-script` with `script` and waits until it listens. A script without `models` gets
   * the fixture's catalogue with `base` and the voice activity model installed: a machine where setup is done.
   */
  async start(script: Script): Promise<void> {
    if (this.child) throw new Error("Earful is already running in this sandbox");
    if (!script.models) {
      const release = await this.serveRelease({ tarball: false });
      script = { ...script, models: release.models };
      for (const m of release.models.filter((m) => m.id === "base" || m.vad)) this.installModel(m);
    }
    const file = this.script(script);
    const env = this.env();
    const bin = join(earfulBinDir(), "earful");
    if (!existsSync(bin)) throw new Error(`${bin} is missing; run journeys through \`just journey-run\`, which builds it`);
    const child = spawn(bin, ["serve", "--test-script", file], { env, stdio: ["ignore", "pipe", "pipe"], detached: false });
    child.stdout?.on("data", (d) => (this.log += String(d)));
    child.stderr?.on("data", (d) => (this.log += String(d)));
    this.child = child;
    const connection = join(env.XDG_RUNTIME_DIR!, "earful", "connection.json");
    await this.herdr.waitFor(() => existsSync(connection) || exited(child), waitMs, "Earful to listen");
    if (exited(child)) throw new Error(`earful serve exited with ${child.exitCode ?? child.signalCode}:\n${this.log}`);
  }

  /** The environment Earful runs in: the window's, with the sandbox core's session for its herdr sink. */
  env(): NodeJS.ProcessEnv {
    const h = this.herdr;
    if (!h.runtime) throw new Error("start herdr with a PATH folder (StartOptions.path) to run Earful");
    return {
      ...h.env,
      HOME: join(h.root, "user-home"),
      HC_SESSION: `herdr-app-${h.name}`,
      XDG_STATE_HOME: join(h.root, "state"),
    };
  }

  /** Writes Earful's config.toml in the sandbox (before Earful starts), e.g. a short recording limit. */
  writeConfig(toml: string): void {
    const dir = join(this.env().XDG_CONFIG_HOME!, "earful");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.toml"), toml);
  }

  /** Kills the service this fixture started, as a crash would: no goodbye to its clients (ADR 0007). */
  kill(): void {
    this.child?.kill("SIGKILL");
    this.child = null;
  }

  /** Stops the service this fixture started as `pkill earful` does (SIGTERM): it shuts down in order. */
  terminate(): void {
    this.child?.kill("SIGTERM");
    this.child = null;
  }

  /** The held downloads (`serveRelease({hold})`) that Earful gave up before they ended, as after `models.cancel`. */
  givenUpDownloads(): string[] {
    return [...this.givenUp];
  }

  /** What the scripted clipboard holds, or null when nothing was copied. */
  clipboard(): string | null {
    return existsSync(this.clipboardFile) ? readFileSync(this.clipboardFile, "utf8") : null;
  }

  /** Where Earful's test mode logs each connection's calls and events (next to the script; modules/earful's testmode.rs). */
  get protocolLogFile(): string {
    return join(this.dir, "protocol-log.jsonl");
  }

  /** The protocol log, or null when no test-mode Earful ran in this sandbox. */
  protocolLog(): string | null {
    return existsSync(this.protocolLogFile) ? readFileSync(this.protocolLogFile, "utf8") : null;
  }

  /** What Earful printed, for a failed path's log. */
  diagnostics(): string {
    return `--- earful log\n${this.log.trim() || "(empty)"}`;
  }

  /** Stops the service now (`earful service stop --now`), then the process if it is still there. */
  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
    // A service the mod started (not this fixture) stops too.
    if (this.herdr.runtime) spawnSync(join(earfulBinDir(), "earful"), ["service", "stop", "--now"], { env: this.env(), timeout: waitMs });
    const child = this.child;
    if (!child) return;
    this.child = null;
    if (!(await untilExit(child))) child.kill("SIGTERM");
  }
}
