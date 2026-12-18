# 0021. Write user journeys as tests, and build their storyboards in CI instead of committing them

- Status: Accepted
- Date: 2026-12-18
- Authors: @dafrick
- Scope: `modules/**`, `scripts/journeys/**`, `.github/workflows/**`, `openspec/changes/**`
- Change: storyboards-as-artifacts
- Supersedes: [0018](0018-executable-user-journeys.md)
- Overrides: none
- Enforced by: `journey-check`, `actions-check`, review

## Summary

In the context of user journeys that run as tests and produce our UX reference storyboards, facing
a repo that grows with every UI change and a full journey run on every push, we decided to keep journeys as tests
that pass or fail, to build storyboards in CI only for changes that can affect them, running only affected
journeys, and to publish main's on GitHub Pages, and not committing storyboards nor running every journey always,
to achieve a small repo and fast checks with a current reference, accepting a selection rule to maintain and
pictures reviewed outside the diff.

## Context

ADR 0018 made each user journey a Playwright test that drives the real mod in a headless herdr-app against Earful's
test mode, and generated a clickable storyboard and GIFs from each run. That part works: the journeys catch UI
regressions, and the storyboards are the reference for how the product looks and behaves.

ADR 0018 also had the storyboards committed and checked byte for byte. In practice:

- they are hundreds of files and tens of megabytes, rewritten by every change of the look, and they stay in the
  history for good;
- the check runs every journey on every push, locally and in CI, even for a change to a doc;
- a pull request shows changed pictures as binary files, which few people open.

herdr-app is a native GPUI app, so a browser driver cannot click it. Its headless sandbox (Linux only) can, and
Playwright Test runs tests that use no browser. A real Whisper model is slow and its text varies, so journeys use
Earful's test mode, which replaces only the microphone and the model.

The README demo is an animation made by one journey. It has to stay in the repo, because the README shows it.

GitHub Actions keeps a workflow's files as artifacts for a limited time and lets a pull request link to them.
GitHub Pages serves one static site per repo, deployed from a workflow without a branch to commit to.

## Options considered

1. **Keep committing the storyboards (ADR 0018)**: the diff shows them, but the repo grows without end and every
   push pays for a full run.
2. **Commit them to a separate branch or repo**: the main history stays small, but the pictures still pile up
   somewhere, and every run must write to the repo.
3. **Build them in CI only when a change can affect them, run only the affected journeys, publish main's on
   GitHub Pages and link a pull request's from the pull request**: nothing generated is committed except the README
   demo, and most changes run few journeys or none; needs a rule that maps a change to its journeys.
4. **The same, with pull request previews on GitHub Pages**: pictures open in the browser, but the site would
   serve files made by a pull request's code, and a privileged workflow would have to publish them.

## Decision

What stays from ADR 0018:

- Each user journey MUST be an automated test, written with Playwright Test, in the module whose UI it describes.
  Each path through a journey is one test, made of described steps (who acts, what is checked, which branch is
  taken), written with the shared step helper. Each check and outcome step MUST assert what the person sees, so the
  journey fails when the UI no longer matches it.
- Journeys MUST drive the real mod in a headless herdr-app of a pinned release. They run on Linux only.
- Journeys MUST run against the real Earful built from the same commit, in a test mode that replaces only the
  microphone and the model with scripted input and results. The test mode is part of Earful, owned and tested by
  it, and release builds never include it.
- The storyboards (clickable, following each branch) and the animations MUST be generated from the journey runs.
  They are the UX reference; hand-drawn boards are only sketches before a journey exists.
- An OpenSpec change that adds or changes UI behaviour MUST add or update its journeys in the same change.

What is new:

- Storyboards and their pictures are build output. They MUST NOT be committed. The one exception is a module's
  README demo animation, which MUST be committed and MUST be checked to match its journey.
- A journey passes or fails as a test. Its pictures MUST NOT be compared with committed pictures, except the README
  demo's.
- A change is **UI-relevant** when it touches what the journeys run: a module's UI code, its journeys, the journey
  runner, Earful's code and protocol (the journeys run against the real service), or the environment they run in.
  CI MUST run journeys and keep their storyboards for every UI-relevant pull request, and SHOULD NOT run them for
  other changes.
- A change MUST run the journeys it affects, and only those, decided by one rule that local checks and CI share:
  - each journey declares the UI areas it goes through (for example the mic, the popup, setup), and a module's UI
    code is grouped so that a file belongs to one area;
  - a change to an area runs the journeys that declare it; a change to a journey runs that journey;
  - a change to code shared by several areas, to the runner, to Earful or to the environment, or to anything the
    rule cannot place, MUST run every journey.
- After each UI-relevant change lands on main, CI MUST run every journey and publish the storyboards on the
  project's GitHub Pages site as the reference for main. This full run also catches anything the selection missed.
- A pull request that runs journeys MUST get a link to its storyboards, kept as a workflow artifact, posted in the
  pull request. Storyboards made by a pull request MUST NOT be published on the project's site, and the jobs that
  run a pull request's code MUST NOT hold a token that can write to the repo.

## Consequences

- The repo stops growing with the look of the UI. The old pictures still sit in the history until it is rewritten,
  which is a separate step.
- A change to docs, specs or other tools runs no journeys; a change to one area runs the journeys that cover it.
  A change to shared code or Earful still runs them all.
- The reference for main is always one complete run, viewable in a browser without a checkout.
- Reviewers no longer see changed pictures in the diff; they open the pull request's storyboards, which can name
  the steps that look different from main's.
- Each journey must declare its areas, and the mod's code must stay grouped by area; a journey that declares too
  little is caught only by main's full run.
- Storyboards of a pull request expire with its artifacts; the reference for main does not.
- Journeys run only on Linux. CI needs the pinned herdr-app, Weston and a software-rendered display.
- The sandbox script is a herdr-app development tool, not a published interface. We pin it with the release and
  SHOULD ask upstream to support it; if it changes, the runner's fixture absorbs the change.
- The Pages site and the workflows that publish and comment are new things to keep secure.

## Links

- ADR 0018 (superseded), ADR 0002, ADR 0005, ADR 0019.
- `openspec/changes/storyboards-as-artifacts/` (the selection rule, the CI jobs, the local check).
- Playwright Test: https://playwright.dev/docs/test-intro, tags: https://playwright.dev/docs/test-annotations#tag-tests
- GitHub Pages with Actions: https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages
- Workflow artifacts: https://docs.github.com/en/actions/concepts/workflows-and-actions/workflow-artifacts
