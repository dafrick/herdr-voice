#!/bin/sh
# The owner's machine's nightly performance job (nightly-performance design 10, 11), run by earful-perf.service
# as the dedicated user. It checks its inputs, then runs scripts/perf-nightly.ts in the repo's Nix dev shell, which
# picks the commit, measures, signs the night and dispatches perf-ingest.yml. Its inputs come only from the
# environment, so the agentos module (dafrick/agentos#39) sets them and nothing here assumes a layout:
#
#   the token        $CREDENTIALS_DIRECTORY/token (systemd LoadCredential=), or the file EARFUL_PERF_TOKEN_FILE
#   the signing key  EARFUL_PERF_SIGN_KEY, an ssh-keygen ed25519 private key
#   the machine id   EARFUL_PERF_MACHINE, as in scripts/perf/machines.json
#   the clone        EARFUL_PERF_REPO
#
# The token is passed on as a path, never as its text. Install this file where the job cannot write it (see
# earful-perf.service): it must not run from the clone, which the job and the code it measures can change.
set -eu

fail() {
  echo "nightly.sh: $1" >&2
  exit 1
}

if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -f "$CREDENTIALS_DIRECTORY/token" ]; then
  token="$CREDENTIALS_DIRECTORY/token"
elif [ -n "${EARFUL_PERF_TOKEN_FILE:-}" ]; then
  [ -f "$EARFUL_PERF_TOKEN_FILE" ] || fail "EARFUL_PERF_TOKEN_FILE ($EARFUL_PERF_TOKEN_FILE) is not a file"
  token="$EARFUL_PERF_TOKEN_FILE"
else
  fail "no token: set it as the systemd credential 'token' (CREDENTIALS_DIRECTORY) or the file EARFUL_PERF_TOKEN_FILE"
fi
[ -n "${EARFUL_PERF_SIGN_KEY:-}" ] || fail "EARFUL_PERF_SIGN_KEY is not set: the path of the machine's signing key"
[ -f "$EARFUL_PERF_SIGN_KEY" ] || fail "EARFUL_PERF_SIGN_KEY ($EARFUL_PERF_SIGN_KEY) is not a file"
[ -n "${EARFUL_PERF_MACHINE:-}" ] || fail "EARFUL_PERF_MACHINE is not set: the machine id, as in scripts/perf/machines.json"
printf '%s' "$EARFUL_PERF_MACHINE" | grep -Eq '^owner-[a-z0-9-]{1,32}$' || fail "EARFUL_PERF_MACHINE ($EARFUL_PERF_MACHINE) is not owner-<id>"
[ -n "${EARFUL_PERF_REPO:-}" ] || fail "EARFUL_PERF_REPO is not set: the path of the clone"
[ -d "$EARFUL_PERF_REPO/.git" ] || fail "EARFUL_PERF_REPO ($EARFUL_PERF_REPO) is not a git clone"

EARFUL_PERF_TOKEN_PATH="$token"
export EARFUL_PERF_TOKEN_PATH EARFUL_PERF_SIGN_KEY EARFUL_PERF_MACHINE EARFUL_PERF_REPO
cd "$EARFUL_PERF_REPO"
# The job's own code is main's newest: only reviewed code runs here. Hooks and fsmonitor are off, and every tracked
# file and untracked one is put back, so nothing last night left runs.
# The clone's config is written again each night: last night's code could have pointed the remote elsewhere, or
# added a url rewrite or a filter. The fetch names the fixed URL.
url=https://github.com/dafrick/herdr-voice.git
printf '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = %s\n\tfetch = +refs/heads/main:refs/remotes/origin/main\n' "$url" > .git/config
git_() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
git_ fetch --quiet --no-tags "$url" +refs/heads/main:refs/remotes/origin/main
git_ checkout --quiet --force --detach FETCH_HEAD
git_ clean --quiet -ffd
exec nix develop "$EARFUL_PERF_REPO" -c node scripts/perf-nightly.ts
