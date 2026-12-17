// The popup's settings as plain data (mod/lib/settings.js; herdr-app-ui spec "Result and settings popup").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { COMMON_LANGUAGES, LANGUAGES, afterAnswer, buttonLabel, closeQuestion, languageChoices, languageName, limitError, modelChoices, questionLines, unsavedChanges } from "../../mod/lib/settings.js";

const config = { device: "system", model: "base", language: "auto", vocabulary: ["Herdr"], rules: [{ from: "hurdle", to: "herdr" }], limit_s: 300 };
const fields = { model: "base", language: "auto", vocabulary: "Herdr", rules: "hurdle = herdr", limit: "300" };

test("nothing is unsaved while the fields match the settings Earful returned", () => {
  assert.equal(unsavedChanges(config, fields), false);
  // Blank lines and spaces around terms are not changes.
  assert.equal(unsavedChanges(config, { ...fields, vocabulary: " Herdr \n\n", rules: "hurdle=herdr\n" }), false);
});

test("each setting that waits for Save counts as unsaved", () => {
  assert.equal(unsavedChanges(config, { ...fields, language: "de" }), true);
  assert.equal(unsavedChanges(config, { ...fields, model: "small" }), true);
  assert.equal(unsavedChanges(config, { ...fields, vocabulary: "Herdr\nEarful" }), true);
  assert.equal(unsavedChanges(config, { ...fields, rules: "" }), true);
  assert.equal(unsavedChanges(config, { ...fields, limit: "120" }), true);
});

test("the microphone and the toggle key never count: they are saved at once", () => {
  assert.equal(unsavedChanges({ ...config, device: "USB Headset" }, fields), false);
});

test("without settings loaded, nothing is unsaved", () => {
  assert.equal(unsavedChanges(null, fields), false);
});

test("languages: Auto-detect, the common ones, then the rest by name", () => {
  const choices = languageChoices();
  assert.deepEqual(choices[0], { value: "auto", label: "Auto-detect" });
  assert.deepEqual(choices.slice(1, 1 + COMMON_LANGUAGES.length).map((c: { value: string }) => c.value), COMMON_LANGUAGES);
  const rest = choices.slice(1 + COMMON_LANGUAGES.length).map((c: { label: string }) => c.label);
  assert.deepEqual(rest, [...rest].sort((a, b) => a.localeCompare(b)));
  assert.equal(choices.length, 1 + Object.keys(LANGUAGES).length, "every language once");
  assert.equal(languageName("de"), "German");
  assert.equal(languageName("auto"), "Auto-detect");
  assert.equal(languageName("xx"), "xx", "an unknown code shows as it is");
});

test("Whisper's languages with a two-letter code, as Earful accepts them", () => {
  assert.equal(Object.keys(LANGUAGES).length, 98);
  assert.equal(LANGUAGES.jw, "Javanese", "whisper.cpp's code for Javanese");
});

test("models: every size but the voice activity model, with its download size and whether it is installed", () => {
  const models = [
    { id: "tiny", size_bytes: 77_700_000, english_only: false, installed: true, selected: false, companion: false },
    { id: "base", size_bytes: 147_900_000, english_only: false, installed: true, selected: true, companion: false },
    { id: "small.en", size_bytes: 487_600_000, english_only: true, installed: false, selected: false, companion: false },
    { id: "silero", size_bytes: 885_000, english_only: false, installed: true, selected: false, companion: true },
  ];
  assert.deepEqual(modelChoices(models).map((m: { value: string; label: string }) => [m.value, m.label]), [
    ["tiny", "tiny · 78 MB · installed"],
    ["base", "base · 148 MB · installed"],
    ["small.en", "small.en (English) · 488 MB"],
  ]);
});

test("buttons say on themselves that they worked", () => {
  assert.equal(buttonLabel("copy", "Copy", null), "Copy");
  assert.equal(buttonLabel("copy", "Copy", "copy"), "Copied ✓");
  assert.equal(buttonLabel("copy-raw", "Copy without replacements", "copy-raw"), "Copied ✓");
  assert.equal(buttonLabel("copy", "Copy", "copy-raw"), "Copy", "only the button clicked");
  assert.equal(buttonLabel("insert", "Insert again", "insert"), "Inserted ✓");
  assert.equal(buttonLabel("save", "Save", "save"), "Saved ✓");
});

test("a recording limit that is not a number of seconds is an error, not a silent no-op", () => {
  assert.equal(limitError("120"), null);
  assert.equal(limitError(" 90 "), null);
  assert.equal(limitError(""), null, "blank keeps the current limit");
  assert.equal(limitError("0"), "The recording limit needs a number of seconds above 0");
  assert.equal(limitError("abc"), "The recording limit needs a number of seconds above 0");
});

test("closing asks about unsaved settings, else about a download still under way, else nothing", () => {
  assert.equal(closeQuestion({ unsaved: true, download: null }), "save");
  assert.equal(closeQuestion({ unsaved: true, download: { id: "small" } }), "save");
  assert.equal(closeQuestion({ unsaved: false, download: { id: "small" } }), "download");
  assert.equal(closeQuestion({ unsaved: false, download: null }), null);
});

test("“Save changes?” says that a download under way stops too (review of #46, new 3)", () => {
  assert.deepEqual(questionLines("save", { download: null }), ["Save changes?"]);
  assert.deepEqual(questionLines("save", { download: { id: "small" } }), ["Save changes?", "Downloading small stops too"]);
  assert.deepEqual(questionLines("download", { download: { id: "small" } }), ["Stop downloading small?"]);
  assert.deepEqual(questionLines(null, { download: { id: "small" } }), []);
});

test("an answer goes on to what asked: closing, or setup for “Run setup again” (review of #46, new 1)", () => {
  assert.deepEqual(afterAnswer("save", { then: "close" }), { save: true, go: "close" });
  assert.deepEqual(afterAnswer("discard", { then: "close" }), { save: false, go: "close" });
  assert.deepEqual(afterAnswer("save", { then: "setup" }), { save: true, go: "setup" });
  assert.deepEqual(afterAnswer("discard", { then: "setup" }), { save: false, go: "setup" });
  assert.deepEqual(afterAnswer("stop", { then: "setup" }), { save: false, go: "setup" });
  assert.deepEqual(afterAnswer("keep", { then: "setup" }), { save: false, go: null }, "only Keep editing stays");
});
