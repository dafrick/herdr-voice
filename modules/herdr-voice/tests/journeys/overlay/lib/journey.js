// The journeys' copy of mod/lib/journey.js, laid over the sandbox's copy of the mod (scripts/journeys/lib/herdr.ts).
// Never released: the release refuses a mod whose journey.js is not the shipped one.

/** The journeys' sandbox: the mod reports what it shows and holds its timed forms where its layout asks. */
export const JOURNEY = true;

/** A file on the journeys' release server (`earful.serveRelease`): plain HTTP on 127.0.0.1, one path segment. */
export function testRelease(url) {
  const m = /^http:\/\/127\.0\.0\.1:\d{1,5}\/([A-Za-z0-9._-]+)$/.exec(url);
  return m !== null && m[1] !== "." && m[1] !== "..";
}
