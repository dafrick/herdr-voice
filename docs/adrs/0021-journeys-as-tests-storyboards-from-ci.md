# 0021. Write user journeys as tests, and build their storyboards in CI instead of committing them

- Status: Accepted
- Date: 2026-12-18
- Authors: @dafrick
- Scope: `modules/**`, `scripts/journeys/**`, `.github/workflows/ci.yml`, `.github/workflows/journeys.yml`, `openspec/changes/**`
- Change: storyboards-as-artifacts
- Supersedes: [0018](0018-executable-user-journeys.md)
- Overrides: none
- Enforced by: `journey-check`, `actions-check`, review

## Summary

In the context of user journeys that run as tests and produce our UX reference storyboards, facing a repo that
grows with every UI change and a full journey run on every push, we decided to keep journeys as tests that pass or
fail, to build storyboards in CI and never commit them, to skip journeys for changes known not to affect them, and
to publish main's nightly on GitHub Pages, and not committing storyboards nor running every journey always, to
achieve a small repo and fast checks with a current reference, accepting pictures reviewed outside the diff.

## Context

We design the UI as user journeys: what a person does, what they see, and where the path branches. Drawings of
journeys drift from the product as soon as it changes, so each journey is a test that drives the product, and the
storyboards people look at are generated from its run.

herdr-app is a native GPUI app, so a browser driver cannot click it. Its headless sandbox (Linux only) can, and
Playwright Test runs tests that use no browser: it names steps, attaches files, and hands every step to a custom
reporter. The mod needs Earful, but a real Whisper model is slow and its text varies, so the journeys need a test
mode of Earful that replaces the microphone and the model with scripted input and results.

Today the generated storyboards are committed: 459 files and 28 MB for herdr-voice, rewritten by every change of
the look and kept in the history for good. A check runs every journey on every push and compares the pictures
with the committed ones: about 25 minutes locally and most of CI's check job, even for a change to a doc. A pull
request shows changed pictures as binary files, which few people open.

The README demo is an animation made by one journey. The README shows it, so it has to be in the repo.

GitHub Actions keeps a workflow's files as artifacts for a limited time, and a job summary can link them. GitHub
Pages serves one static site per repo, deployed from a workflow without a branch to commit to.

## Options considered

1. **Commit the storyboards and check them against each run**: the diff shows them, but the repo grows without
   end and every push pays for a full run.
2. **Commit them to a separate branch or repo**: the main history stays small, but the pictures still pile up
   somewhere, and every run must write to the repo.
3. **Build them in CI, never commit them, skip journeys for changes known not to affect them, publish main's on
   GitHub Pages, and link a pull request's artifact from its CI run**: nothing generated is committed except the
   README demo, and most changes that are not UI run no journeys.
4. **The same, with pull request previews on GitHub Pages**: pictures open in the browser, but the site would
   serve files made by a pull request's code, and a privileged workflow would have to publish them.

## Decision

- Each user journey MUST be an automated test, written with Playwright Test, in the module whose UI it describes.
  Each path through a journey is one test, made of described steps (who acts, what is checked, which branch is
  taken), written with the shared step helper. Each check and outcome step MUST assert what the person sees, so the
  journey fails when the UI no longer matches it.
- Journeys MUST drive the real mod in a headless herdr-app of a pinned release. They run on Linux only.
- Journeys MUST run against the real Earful built from the same commit, in a test mode that replaces only the
  microphone and the model with scripted input and results. The test mode is part of Earful, owned and tested by
  it, and release builds never include it.
- The storyboards (clickable, following each branch) and animations MUST be generated from the journey runs. They
  are the UX reference; hand-drawn boards are only sketches before a journey exists.
- Storyboards and their pictures are build output and MUST NOT be committed. The one exception is a module's README
  demo animation, which MUST be committed and MUST be checked to match its journey.
- A journey passes or fails as a test. Its pictures MUST NOT be compared with committed pictures, except the README
  demo's.
- A change MUST run every journey it may affect, by one rule that local checks and CI share. Only changes on an
  explicit list of paths known not to affect journeys (docs, specs, decisions, tools the journeys do not use) MAY
  run none; anything else, including a file the rule does not know, MUST run every journey. Two narrower cases:
  - a change made only of journey files MAY run only those journeys;
  - a change to Earful alone MAY run a small marked set of journey paths that together make every protocol call
    the mod makes and receive every event it handles, which a check MUST confirm; a change to Earful's protocol or
    its test mode MUST run every journey.
- Every night that main has moved since the last successful full run, CI MUST run every journey on main and
  publish the storyboards on the project's GitHub Pages site as the reference for main. Only main MAY deploy to the
  site. A failing full run MUST be reported where the maintainers see it.
- Each release workflow MUST run every journey at the tagged commit, and MUST NOT publish unless they pass.
- A pull request run that runs journeys MUST keep their storyboards as a workflow artifact and link it from the run's
  summary. Storyboards made by a pull request MUST NOT be published on the project's site, and jobs that run a
  pull request's code MUST NOT hold a token that can write to the repo.
- An OpenSpec change that adds or changes UI behaviour MUST add or update its journeys in the same change.

## Consequences

- The repo stops growing with the look of the UI. The old pictures stay in the history until it is rewritten,
  which is a separate step.
- A change to docs, specs or unrelated tools runs no journeys; a change to Earful alone runs a few. Most other
  changes still run them all.
- The reference for main is one complete run, viewable in a browser without a checkout. It can be a day behind.
- A journey broken by a change that ran only the smaller set shows up in the nightly run, not in its pull request.
- Reviewers no longer see changed pictures in the diff; they open the pull request's artifact.
- The list of paths that run nothing must be kept short and right; a wrong entry hides a broken journey until the
  nightly run.
- Storyboards of a pull request expire with its artifacts; the reference for main does not.
- CI needs the pinned herdr-app, Weston and a software-rendered display; journeys are slower than unit tests.
- The sandbox script is a herdr-app development tool, not a published interface. We pin it with the release and
  SHOULD ask upstream to support it; if it changes, the runner's fixture absorbs the change.
- Earful carries a test mode. It is small, off in release builds, and its own tests keep it honest.

## Links

- ADR 0002, ADR 0005, ADR 0019.
- `openspec/changes/storyboards-as-artifacts/` (the selection rule, the CI jobs, the local check).
- Playwright Test: https://playwright.dev/docs/test-intro, tags: https://playwright.dev/docs/test-annotations#tag-tests
- GitHub Pages with Actions: https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages
- Workflow artifacts: https://docs.github.com/en/actions/concepts/workflows-and-actions/workflow-artifacts
