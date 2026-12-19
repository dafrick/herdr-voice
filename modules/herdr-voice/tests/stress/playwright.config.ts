// The stress paths (#47) with the journeys' fixtures and sandbox: `just journey-stress-run` runs them through this
// config (scripts/stress.ts). They are not user journeys (ADR 0021), so the journeys' own config never sees them.
import base from "../../../../scripts/journeys/playwright.config.ts";

export default {
  ...base,
  testMatch: "**/*.stress.ts",
  testIgnore: [],
  reporter: [["list"]],
  projects: (base.projects ?? []).filter((p) => p.name === "herdr-voice").map((p) => ({ ...p, testDir: import.meta.dirname })),
};
