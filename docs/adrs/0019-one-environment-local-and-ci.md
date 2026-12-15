# 0019. Run everything locally and in CI in one Nix environment, through just

- Status: Accepted
- Date: 2026-12-15
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `actions-check`, review

## Summary

In the context of contributors who want their machines left tidy and checks that need pinned tools and a
headless herdr-app, facing failures that happen only in CI or only on one machine, we decided that a Nix flake
defines the one environment, used in a dev container or on the host, with every CI job only running a `just`
recipe in it, and not a container image as a second definition nor CI steps of their own, to achieve every check
and test running the same everywhere, accepting Nix as a requirement.

## Context

ADR 0004 makes `just` the entry point for every task. When CI installs tools its own way, a CI failure cannot be
reproduced locally, and agents cannot run what CI runs.

A Nix dev shell puts pinned tools on the path of the current shell. It installs nothing system-wide: the tools
live in the Nix store and are removed by garbage collection. It does not isolate what the programs do when they
run: files in the person's config and data folders, background services, ports.

A dev container isolates all of that, and works the same on Linux, in Codespaces, and on macOS and Windows through
Docker. On a Linux host it can use the GPU and the sound server when they are passed in; on macOS and Windows,
Docker runs a Linux VM that sees neither.

## Options considered

1. **Each contributor installs tools; CI installs its own**: nothing to maintain, and the problem stays.
2. **A container image as the environment, with CI in the same image**: isolated, but the image becomes a second
   definition next to the Nix package, and on macOS it has no GPU or microphone.
3. **A Nix flake as the environment, used in a dev container or on the host, with CI inside it**: one
   definition; each person picks isolation or direct hardware access.

## Decision

- A Nix flake with a lock file MUST define the one environment for building, checking and testing every module.
- Contributors MAY use it in either of two ways, and both MUST be supported and documented:
  - **in the dev container**, which installs Nix and enters the flake and holds no tools of its own. It is the
    default for anyone who wants their machine untouched. On Linux hosts it SHOULD pass through the GPU and the
    sound server, so real dictation works inside it.
  - **on the host**, by entering the flake directly. Programs started from it MUST keep their runtime files in
    the working tree or a temporary folder, never in the person's real config and data folders.
- Every check and test MUST be a `just` recipe (ADR 0004) that behaves the same in the container, on the host and
  in CI.
- Every CI job MUST only run a `just` recipe in the flake environment; workflows MUST NOT install tools or contain
  test logic of their own.
- A setup without Nix MAY be documented as a fallback; it is not run in CI.

## Consequences

- A failing CI job is reproduced with the same recipe in the dev container or on any Linux host with Nix.
- Agents can run every check and test the way CI does.
- Contributors who want isolation get it without a second definition of the tools.
- Journeys need Linux: on macOS and Windows they run in the dev container. Real microphone and GPU work on those
  systems happens on the host, where Nix runs the checks and builds.
- CI caches the Nix store; without the cache, the first run is slow.
- Release builds for macOS and Windows (ADR 0017) may need their own recipes, still started through `just`.

## Links

- Nix flakes: https://nix.dev/concepts/flakes, Development containers: https://containers.dev
- ADR 0004, ADR 0017, ADR 0018, `openspec/changes/add-repo-foundation/` (design 1 and 2i).
