# 0018. Write user journeys as tests and generate the storyboards from them

- Status: Superseded by [0021](0021-journeys-as-tests-storyboards-from-ci.md)
- Date: 2026-12-15
- Authors: @dafrick
- Scope: `modules/**`, `openspec/changes/**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `journey-check`, review

## Summary

In the context of user journeys and UI mocks that we design before the code and want to keep as a reference,
facing drawings that drift from the product as soon as it changes, we decided to write each journey as a
Playwright test that drives the real mod in a headless herdr-app against Earful's test mode, with described
steps from which a reporter generates GIFs and a clickable storyboard, and not hand-drawn boards nor generated
drawings, to achieve journeys that fail when the product no longer matches them, accepting a Linux-only
journey run and a heavier CI.

## Context

The journeys and mocks so far live on a design canvas. They were useful for deciding the behaviour, but nothing
ties them to the code: the clipboard fallback (ADR 0012) changed four places by hand. The specs hold the
scenarios, but a scenario is text, not something a person can click through.

herdr-app is a native GPUI app, not a web page, so a browser driver cannot click it. It does ship a headless
sandbox (`scripts/sandbox` in herdr-app, Linux only): its own Weston display, core and home, driven by `do`,
`click`, `type`, `key`, `status` and `shot` (a screenshot). It can run a released herdr-app binary. Playwright
Test is a general test runner as well as a browser driver: tests that use no browser run without one, `test.step`
names steps, tests attach files, and a custom reporter receives every step and attachment.

A journey needs Earful, but a real Whisper model is slow and its text varies between runs.

## Options considered

1. **Hand-drawn boards on a design canvas**: quick to sketch, but they drift and nothing checks them.
2. **Journey files that generate drawings**: diffable and checked for drift against themselves, but still not
   against the product.
3. **Journeys as tests that drive the product, with the storyboard generated from the run**: the story and the
   product cannot disagree; needs a driver and a test mode for Earful.

## Decision

- Each user journey MUST be an automated test, written with Playwright Test, in the module whose UI it
  describes. Each path through a journey is one test, made of described steps (who acts, what is checked, which
  branch is taken), and each outcome step MUST assert what the person sees, so the journey fails when the UI no
  longer matches it.
- Journeys MUST drive the real mod in a headless herdr-app of a pinned release. They run on Linux only.
- Journeys MUST run against the real Earful built from the same commit, in a test mode that replaces only the
  microphone and the model with scripted input and results. The test mode is part of Earful, owned and tested by
  it, and release builds never include it.
- The storyboards (clickable, following each branch) and animations MUST be generated from the journey runs and
  checked in, and a check MUST fail when they are out of date. They are the UX reference; hand-drawn boards are
  only sketches before a journey exists.
- An OpenSpec change that adds or changes UI behaviour MUST add or update its journeys in the same change.

How the runner, the step helper and the reporter work is in `add-repo-foundation` (design 2g).

## Consequences

- The storyboards and GIFs always show the product as it is, and a pull request shows their change.
- Journeys double as end-to-end tests of the mod with the real service.
- Journeys run only on Linux. CI needs the pinned herdr-app, Weston and a software-rendered display; runs are
  slower than unit tests.
- The sandbox script is a herdr-app development tool, not a published interface. We pin it with the release and
  SHOULD ask upstream to support it; if it changes, the `herdr` fixture absorbs the change.
- Earful carries a test mode. It is small, off in release builds, and its own tests keep it honest.
- Screenshots depend on fonts and rendering; the pinned environment (ADR 0019) keeps them stable.

## Links

- Playwright Test: https://playwright.dev/docs/test-intro, reporters: https://playwright.dev/docs/test-reporters
- herdr-app `scripts/sandbox` and `AGENTS.md` (sandbox commands).
- ADR 0003, ADR 0012, ADR 0019, `openspec/changes/add-repo-foundation/` (design 2g).
