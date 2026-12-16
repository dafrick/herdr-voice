// Earful in test mode for journeys (ADR 0018, add-voice-dictation design 16): the real service, built from this
// commit with the `test-mode` feature (`just earful-test-mode-build`), started with a test script per path, so the
// microphone and the model are scripted and everything else is real. The script format is Earful's published
// interface (modules/earful/CONTRIBUTING.md, "Test scripts").
//
// It runs in the window's environment (the sandbox's XDG folders and PATH, scripts/journeys/lib/herdr.ts) with the
// sandbox core's HC_SESSION, so the mod's `earful service connect` finds it and its herdr-terminal sink pastes into
// the sandbox's terminals, never the person's. `stop()` stops it; the herdr fixture's reaper also stops anything
// left with the sandbox's HC_SESSION.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../lib/repo.ts";
import type { Herdr } from "./herdr.ts";

/** Where `just earful-test-mode-build` puts the test-mode binary; `EARFUL_JOURNEY_BIN` overrides it. */
export function earfulBinDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.EARFUL_JOURNEY_BIN_DIR || join(repoRoot, "modules/earful/target/journey");
}

/** A transcription result, as in the test script. */
export type Transcript =
  | { result: "text"; text: string; delay_ms?: number }
  | { result: "no_speech"; delay_ms?: number }
  | { result: "error"; detail: string; delay_ms?: number };

/** A test script without its `version`; paths are relative to the script's folder. */
export interface Script {
  audio?:
    | { source: "silence" }
    | { source: "wav"; path: string; at_end?: "silence" | "stop" | "lost" }
    | { source: "none" }
    | { source: "unavailable"; device: string };
  transcripts?: Transcript[];
  clipboard?: { to: "system" } | { to: "file"; path: string } | { to: "unavailable" };
}

/** A tone as a 16 kHz mono WAV: steady levels, so the meter holds still and screenshots settle. Synthetic. */
export function toneWav(seconds: number, amplitude = 0.3, hz = 220): Buffer {
  const rate = 16_000;
  const n = rate * seconds;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amplitude * 32767), i * 2);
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

export class Earful {
  private readonly herdr: Herdr;
  private readonly dir: string;
  private child: ChildProcess | null = null;
  private log = "";

  constructor(herdr: Herdr) {
    this.herdr = herdr;
    this.dir = join(herdr.root, "earful");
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

  /** Starts `earful serve --test-script` with `script` and waits until it listens. */
  async start(script: Script): Promise<void> {
    if (this.child) throw new Error("Earful is already running in this sandbox");
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, "script.json");
    writeFileSync(file, `${JSON.stringify({ version: 1, ...script }, null, 2)}\n`);
    const env = this.env();
    const bin = join(earfulBinDir(), "earful");
    if (!existsSync(bin)) throw new Error(`${bin} is missing; run journeys through \`just journey-run\`, which builds it`);
    const child = spawn(bin, ["serve", "--test-script", file], { env, stdio: ["ignore", "pipe", "pipe"], detached: false });
    child.stdout?.on("data", (d) => (this.log += String(d)));
    child.stderr?.on("data", (d) => (this.log += String(d)));
    this.child = child;
    const connection = join(env.XDG_RUNTIME_DIR!, "earful", "connection.json");
    await this.herdr.waitFor(() => existsSync(connection) || child.exitCode !== null, 15_000, "Earful to listen");
    if (child.exitCode !== null) throw new Error(`earful serve exited with ${child.exitCode}:\n${this.log}`);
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

  /** What the scripted clipboard holds, or null when nothing was copied. */
  clipboard(): string | null {
    return existsSync(this.clipboardFile) ? readFileSync(this.clipboardFile, "utf8") : null;
  }

  /** What Earful printed, for a failed path's log. */
  diagnostics(): string {
    return `--- earful log\n${this.log.trim() || "(empty)"}`;
  }

  /** Stops the service now (`earful service stop --now`), then the process if it is still there. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    spawnSync(join(earfulBinDir(), "earful"), ["service", "stop", "--now"], { env: this.env(), timeout: 10_000 });
    for (let i = 0; i < 30 && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
    if (child.exitCode === null) child.kill("SIGTERM");
  }
}
