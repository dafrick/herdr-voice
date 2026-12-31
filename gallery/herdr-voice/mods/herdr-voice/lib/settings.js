// The popup's settings as plain data (herdr-app-ui spec "Result and settings popup", design 22): the language and
// model lists, what counts as unsaved, and what a button says after it worked. No herdr or gpui calls here, so its
// tests run in Node (tests/unit/settings.test.ts).
import { ERROR, NOTE } from "./known.js";

/**
 * The languages Whisper knows that have an ISO 639-1 code, by the code Earful takes (`config.language`; whisper.cpp
 * calls Javanese `jw`). The protocol documents only "an ISO 639-1 code", and the mod may not read Earful's source
 * (ADR 0003), so the list is kept here; a code Earful refuses comes back as `config.set`'s error.
 */
export const LANGUAGES = {
  af: "Afrikaans", am: "Amharic", ar: "Arabic", as: "Assamese", az: "Azerbaijani", ba: "Bashkir", be: "Belarusian",
  bg: "Bulgarian", bn: "Bengali", bo: "Tibetan", br: "Breton", bs: "Bosnian", ca: "Catalan", cs: "Czech", cy: "Welsh",
  da: "Danish", de: "German", el: "Greek", en: "English", es: "Spanish", et: "Estonian", eu: "Basque", fa: "Persian",
  fi: "Finnish", fo: "Faroese", fr: "French", gl: "Galician", gu: "Gujarati", ha: "Hausa", he: "Hebrew", hi: "Hindi",
  hr: "Croatian", ht: "Haitian Creole", hu: "Hungarian", hy: "Armenian", id: "Indonesian", is: "Icelandic",
  it: "Italian", ja: "Japanese", jw: "Javanese", ka: "Georgian", kk: "Kazakh", km: "Khmer", kn: "Kannada",
  ko: "Korean", la: "Latin", lb: "Luxembourgish", ln: "Lingala", lo: "Lao", lt: "Lithuanian", lv: "Latvian",
  mg: "Malagasy", mi: "Maori", mk: "Macedonian", ml: "Malayalam", mn: "Mongolian", mr: "Marathi", ms: "Malay",
  mt: "Maltese", my: "Burmese", ne: "Nepali", nl: "Dutch", nn: "Norwegian Nynorsk", no: "Norwegian", oc: "Occitan",
  pa: "Punjabi", pl: "Polish", ps: "Pashto", pt: "Portuguese", ro: "Romanian", ru: "Russian", sa: "Sanskrit",
  sd: "Sindhi", si: "Sinhala", sk: "Slovak", sl: "Slovenian", sn: "Shona", so: "Somali", sq: "Albanian",
  sr: "Serbian", su: "Sundanese", sv: "Swedish", sw: "Swahili", ta: "Tamil", te: "Telugu", tg: "Tajik", th: "Thai",
  tk: "Turkmen", tl: "Tagalog", tr: "Turkish", tt: "Tatar", uk: "Ukrainian", ur: "Urdu", uz: "Uzbek",
  vi: "Vietnamese", yi: "Yiddish", yo: "Yoruba", zh: "Chinese",
};

/** The languages listed first, after "Auto-detect". */
export const COMMON_LANGUAGES = ["en", "de", "fr", "es", "it", "pt", "nl", "pl", "ru", "uk", "zh", "ja", "ko", "hi", "ar", "tr"];

const AUTO = { value: "auto", label: "Auto-detect" };

/** The language list: Auto-detect, the common languages, then the rest by name. `[{value, label}]`. */
export function languageChoices() {
  const rest = Object.keys(LANGUAGES)
    .filter((code) => !COMMON_LANGUAGES.includes(code))
    .sort((a, b) => LANGUAGES[a].localeCompare(LANGUAGES[b]));
  return [AUTO, ...[...COMMON_LANGUAGES, ...rest].map((code) => ({ value: code, label: LANGUAGES[code] }))];
}

/** A language's name ("German" for `de`); an unknown code shows as it is. */
export function languageName(code) {
  if (code === "auto" || !code) return AUTO.label;
  return LANGUAGES[code] ?? code;
}

/** A download size as people read it: "1.6 GB", "148 MB", "300 kB". */
export function megabytes(bytes) {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  return bytes >= 1_000_000 ? `${Math.round(bytes / 1_000_000)} MB` : `${Math.max(1, Math.round(bytes / 1000))} kB`;
}

/** What setup and the model list say about a model beyond its size, by id (add-large-v3-turbo design 5). */
const MODEL_HINTS = { "large-v3-turbo": "Most accurate. Slow on most laptops." };

/** A model's hint: its words from `MODEL_HINTS`, and "Runs on the CPU." for one `models.list` marks `cpu_only`. */
export function modelHint(m) {
  return [MODEL_HINTS[m?.id], m?.cpu_only ? "Runs on the CPU." : null].filter(Boolean).join(" ");
}

/**
 * A model as a list shows it: its id, "(English)" for an English-only one, its download size, then `note` (such as
 * " · installed"), then its hint ([`modelHint`]) unless `hint` is false.
 */
export function modelLabel(m, note = "", hint = true) {
  const short = `${m.id}${m.english_only ? " (English)" : ""} · ${megabytes(m.size_bytes)}${note}`;
  const words = hint ? modelHint(m) : "";
  return words ? `${short} · ${words}` : short;
}

/**
 * The model list: every model of `models.list` but the voice activity model (a companion), with its download size,
 * whether it is installed and its hint (`label`), and the same without the hint for the closed list (`short`).
 * `[{value, label, short, installed}]`.
 */
export function modelChoices(models) {
  return (models ?? [])
    .filter((m) => !m.companion)
    .map((m) => {
      const note = m.installed ? " · installed" : "";
      return { value: m.id, label: modelLabel(m, note), short: modelLabel(m, note, false), installed: Boolean(m.installed) };
    });
}

/** Rules as the person edits them: one `from = to` per line. */
export function rulesToText(rules) {
  return (rules ?? []).map((r) => `${r.from} = ${r.to}`).join("\n");
}

/** Parses `from = to` lines; returns `{rules}` or `{error}` naming the first bad line. */
export function textToRules(text) {
  const rules = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const at = line.indexOf("=");
    if (at <= 0) return { error: `Rule on line ${i + 1} needs "from = to"` };
    rules.push({ from: line.slice(0, at).trim(), to: line.slice(at + 1).trim() });
  }
  return { rules };
}

/** Vocabulary as the person edits it: one term per line, blank lines and spaces dropped. */
export function textToVocabulary(text) {
  return text.split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * Whether the popup holds settings that wait for Save: the model, language, vocabulary, rules, limit, clear delay or
 * "Run on" (`backend`) differ from `config`, the settings Earful last returned. The microphone and the toggle key
 * never count, since they are saved at once. `fields`: `{model, language, vocabulary, rules, limit, clear, backend}`
 * as the popup holds them (text for vocabulary, rules and limit).
 */
export function unsavedChanges(config, fields) {
  if (!config) return false;
  if (fields.model !== config.model) return true;
  if ((fields.language || "auto") !== (config.language || "auto")) return true;
  if (JSON.stringify(textToVocabulary(fields.vocabulary)) !== JSON.stringify(config.vocabulary ?? [])) return true;
  const rules = textToRules(fields.rules);
  if (rules.error || JSON.stringify(rules.rules) !== JSON.stringify((config.rules ?? []).map((r) => ({ from: r.from, to: r.to })))) return true;
  if (typeof fields.clear === "number" && typeof config.clipboard_clear_s === "number" && fields.clear !== config.clipboard_clear_s) return true;
  if (typeof fields.backend === "string" && typeof config.backend === "string" && fields.backend !== config.backend) return true;
  const limit = fields.limit.trim();
  if (limit === "") return false;
  const n = Number(limit);
  return !(Number.isFinite(n) && n > 0 && Math.round(n) === config.limit_s);
}

/** Why the recording limit as typed can't be saved, or null (blank keeps the current limit). */
export function limitError(text) {
  const t = text.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? null : "The recording limit needs a number of seconds above 0";
}

/**
 * What closing the popup asks first (design 22): `save` while settings are unsaved, `download` while a model it
 * started is still downloading (closing stops it), or null.
 */
export function closeQuestion({ unsaved, download }) {
  if (unsaved) return "save";
  return download ? "download" : null;
}

/**
 * The words of the question `confirm` asks: "Save changes?", with a second line when leaving also stops a download
 * (Save and Discard both leave), or "Stop downloading <id>?" (review of #46).
 */
export function questionLines(confirm, { download }) {
  if (confirm === "save") return download ? ["Save changes?", `Downloading ${download.id} stops too`] : ["Save changes?"];
  if (confirm === "download") return [`Stop downloading ${download?.id}?`];
  return [];
}

/**
 * What an answer to the question does: whether it saves first, and where it goes on to (`go`): what asked
 * (`then`: "close" the popup, or "setup" for "Run setup again"), or nowhere for Keep editing (null).
 */
export function afterAnswer(choice, { then }) {
  if (choice === "keep") return { save: false, go: null };
  return { save: choice === "save", go: then };
}

/** What a button says after it worked, for about 1.5 s (`flashed` is the id of the button that did). */
const DONE = { copy: "Copied ✓", "copy-raw": "Copied ✓", insert: "Inserted ✓", save: "Saved ✓" };
export const FLASH_MS = 1500;
/** How long a footer confirmation ("Mic removed ✓") stays: longer than a button's, as it says more. */
export const FOOTER_MS = 3000;

/**
 * A button's label: `label`, or what it says while `flashed` names it. A copy says when Earful clears it again
 * (`clearS`, the service's `clipboard_clear_s`), so a paste that comes up empty later is no surprise.
 */
export function buttonLabel(id, label, flashed, clearS = 0) {
  if (flashed !== id) return label;
  const done = DONE[id] ?? label;
  return id.startsWith("copy") ? withClear(done, clearS) : done;
}

/** `text` about a copy, with when it is cleared (`clearS` seconds; 0 or none: it stays). */
export function withClear(text, clearS) {
  return clearS > 0 ? `${text} · clears in ${clearName(clearS)}` : text;
}

/** The delays offered for clearing copied text, in seconds; 0 keeps it. */
export const CLEAR_CHOICES = [0, 60, 300, 900, 3600];

/** A clear delay in words: "Keep", "90 s", "5 min", "1 h". */
export function clearName(seconds) {
  if (!seconds) return "Keep";
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

/** The clear list's rows: the usual delays and `current` (one set with `earful config set`) if it is another. */
export function clearChoices(current) {
  const values = CLEAR_CHOICES.includes(current) || typeof current !== "number" ? CLEAR_CHOICES : [...CLEAR_CHOICES, current].sort((a, b) => a - b);
  return values.map((value) => ({ value, label: value ? `After ${clearName(value)}` : "Keep" }));
}

/** "Run on" (Earful's `backend`, add-backend-setting design 6): what Earful runs on, as the person picks it. */
export const BACKEND_CHOICES = [
  { value: "auto", label: "Automatic" },
  { value: "cpu", label: "CPU" },
  { value: "gpu", label: "GPU" },
];

/**
 * What the popup says under the last result after the GPU engine crashed (isolate-speech-engine design 9): Earful
 * saved `backend = "cpu"` and runs on the CPU until the person changes "Run on".
 */
export const GPU_FALLBACK = "The GPU engine crashed, so Earful now runs on the CPU. You can switch back under Run on.";

/** Whether `outcome` carries the `gpu_fallback` note and is not the one already handled (`handled`, its id). */
export function fellBack(outcome, handled) {
  if (!outcome || outcome.id === handled) return false;
  return (outcome.notes ?? []).some((n) => n.code === NOTE.gpu_fallback);
}

/**
 * The settings after the GPU fallback: `fresh`, Earful's own (`config.get`), and "Run on" as `fresh` says unless the
 * person had picked another choice in the popup (`choice` differs from `config`, the settings it showed).
 */
export function afterGpuFallback({ config, choice, fresh }) {
  const picked = typeof choice === "string" && choice !== config?.backend;
  return { config: fresh, choice: picked ? choice : fresh?.backend ?? choice };
}

/**
 * The `backend` a Save sends: only one the person changed in the popup (`choice` differs from `config`, the settings
 * Earful last returned), so a popup opened before a GPU crash never writes the old choice over Earful's `cpu`
 * (task 4.8). None without GPU support (`choosable`).
 */
export function backendToSave({ choosable, choice, config }) {
  if (!choosable || !config || typeof choice !== "string") return undefined;
  return choice !== config.backend ? choice : undefined;
}

/** What "Run on" shows for an Earful without GPU support (Nix and development builds): no choice to make. */
export const NO_GPU_SUPPORT = "CPU (this Earful has no GPU support)";

/** Whether an Earful whose `hello` listed `backends` can run on a GPU, so "Run on" offers a choice. */
export function gpuSupport(backends) {
  return Array.isArray(backends) && backends.includes("vulkan");
}

/** A `backend` as the list names it; one from a later Earful shows as it is. */
export function backendName(value) {
  return BACKEND_CHOICES.find((c) => c.value === value)?.label ?? String(value ?? "");
}

/**
 * The line under "Run on": what Earful runs on now (`running`, `hello`'s `backend`), or, after a Save that changed
 * it, that Earful restarts (`restarting`) or that the change waits for a restart another dictation holds up
 * (`pending`). `cpuOnly` names the selected model when `models.list` marks it `cpu_only`: Earful runs it on the CPU
 * whatever `hello.backend` says. Null before Earful said what it runs on.
 */
export function backendApplied({ running, restarting = false, pending = false, cpuOnly = null }) {
  if (restarting) return "Restarting Earful…";
  if (pending) return "Applies when Earful restarts";
  if (cpuOnly && running) return `Now on the CPU (${cpuOnly} runs on the CPU)`;
  if (running === "vulkan") return "Now on the GPU; on some laptops the CPU is faster";
  if (running === "cpu") return "Now on the CPU";
  return null;
}

/** The settings Earful names in `invalid_config`'s detail, as the popup names them. */
const SETTING_NAMES = { vocabulary: "The vocabulary", rules: "The replacement rules", limit_s: "The recording limit", device: "The microphone", backend: "Run on" };

/** The line (from 1) of the `index`-th entry of `text`, as the popup drops blank lines before saving. */
function lineOf(text, index) {
  const lines = String(text ?? "").split("\n");
  for (let i = 0, n = -1; i < lines.length; i++) if (lines[i].trim() && ++n === index) return i + 1;
  return index + 1;
}

/**
 * A setting's path in `invalid_config`'s detail (`limit_s`, `vocabulary[3]`, `rules[0].to`) as words, or null.
 * Entries are named by the line the person sees in `typed` (`{vocabulary, rules}` as typed), as "Rule on line N
 * needs …" does.
 */
function settingName(path, typed) {
  const term = /^vocabulary\[(\d+)\]$/.exec(path);
  if (term) return `Vocabulary on line ${lineOf(typed?.vocabulary, Number(term[1]))}: the term`;
  const rule = /^rules\[(\d+)\]\.(from|to)$/.exec(path);
  if (rule) return `Rule on line ${lineOf(typed?.rules, Number(rule[1]))}: the ${rule[2] === "from" ? "left" : "right"} side`;
  return SETTING_NAMES[path] ?? null;
}

/**
 * What the popup says when Earful did not take its settings (Save, or a microphone picked): plain words, never the
 * text of the protocol, of serde or of herdr (rc.2 showed herdr's "cx is no longer valid: …" after Save). A setting
 * Earful refused is named as the popup names it (`typed`: the vocabulary and rules as typed, for line numbers);
 * anything else says only that saving failed.
 */
export function saveErrorText(e, typed) {
  if (e?.is?.(ERROR.busy)) return "Settings apply once the dictation ends";
  if (e?.is?.(ERROR.invalid_config)) {
    // `detail` is "<setting>: <what is wrong>" (the protocol: "`detail` names it").
    const at = String(e.data?.detail ?? "").indexOf(": ");
    const path = at > 0 ? e.data.detail.slice(0, at) : "";
    // The model and the language come from the popup's lists; Earful's words for them name its CLI.
    if (path === "model") return "Earful doesn't know that model; pick another from the list";
    if (path === "language") return "Earful doesn't know that language; pick another from the list";
    const name = settingName(path, typed);
    if (name) return `${name} ${e.data.detail.slice(at + 2).replaceAll("`", "")}`;
    // Earful refuses the same way every time: trying again would not help.
    return "Earful refused a setting";
  }
  return "Couldn't save the settings; try again";
}
