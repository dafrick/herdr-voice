// The mod's journey hooks (ADR 0021), turned off. The journeys lay tests/journeys/overlay/ over their copy of the
// mod, which turns them on there; a release refuses a mod whose journey.js differs from this (scripts/release.ts).
// So nothing a person's environment or layouts hold can change the shipped mod's behaviour.

/**
 * Whether the mod runs in a journey sandbox: where its layout's `journey` prop also says so, it reports what it shows
 * and holds its timed forms.
 */
export const JOURNEY = false;

/** Whether the installer may download `url` though it is not one of Earful's releases: never. */
export function testRelease(_url) {
  return false;
}
