#!/bin/sh
# Installs the herdr-voice mod for Herdr App (add-curl-installer design 2). Each herdr-voice release publishes this
# script with its version written in:
#
#   curl -fsSL https://github.com/dafrick/herdr-voice/releases/latest/download/install.sh | sh
#
# It downloads that release's zip and SHA256SUMS, refuses a zip whose checksum differs, checks the build provenance
# when a recent gh is logged in, puts the mod in ${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/herdr-voice
# (replacing an existing install) and runs `herdr-app check` on it. It needs no root and sends nothing anywhere.
#
# HERDR_VOICE_SKIP_PROVENANCE=1 skips the gh provenance check when gh cannot verify (no network, rate limit); the
# checksum is still checked. HERDR_VOICE_INSTALL_BASE replaces the release's download URL. It is for tests only:
# https, or plain http on 127.0.0.1 or localhost.
#
# Everything is in main, called on the last line, so a download cut off midway runs nothing.

main() {
  set -eu

  version='@VERSION@'
  earful_version='@EARFUL_VERSION@'
  repo='dafrick/herdr-voice'

  case "$version$earful_version" in
    *@*) fail "this is the installer's template; use the install.sh of a herdr-voice release" ;;
  esac

  zip="herdr-voice-$version.zip"
  base="${HERDR_VOICE_INSTALL_BASE:-https://github.com/$repo/releases/download/herdr-voice-v$version}"
  protocols='=https'
  if [ -n "${HERDR_VOICE_INSTALL_BASE:-}" ]; then
    case "$base" in
      https://*) ;;
      # No userinfo: in http://127.0.0.1:x@example.com/ the host is example.com.
      http://*@*) fail "HERDR_VOICE_INSTALL_BASE must be an https URL, or http on 127.0.0.1 or localhost without a user (it is $base)" ;;
      http://127.0.0.1:* | http://127.0.0.1/* | http://localhost:* | http://localhost/*) protocols='=https,http' ;;
      *) fail "HERDR_VOICE_INSTALL_BASE must be an https URL, or http on 127.0.0.1 or localhost (it is $base)" ;;
    esac
  fi

  os=$(uname -s)
  arch=$(uname -m)
  if [ "$os" != Linux ]; then fail "herdr-voice runs on Linux only (this is $os)"; fi
  case "$arch" in
    x86_64 | aarch64) ;;
    *) fail "herdr-voice runs on x86_64 and aarch64 only (this is $arch)" ;;
  esac
  if ! command -v herdr-app >/dev/null 2>&1; then
    fail "herdr-app is not on your PATH. Install Herdr App first (https://herdr.dev/download), then run this again."
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    sha() { sha256sum "$1"; }
  elif command -v shasum >/dev/null 2>&1; then
    sha() { shasum -a 256 "$1"; }
  else
    fail "neither sha256sum nor shasum is installed; one is needed to check the download"
  fi
  if command -v unzip >/dev/null 2>&1; then
    unpack() { unzip -q "$1" -d "$2"; }
  elif command -v python3 >/dev/null 2>&1; then
    unpack() { python3 -m zipfile -e "$1" "$2"; }
  else
    fail "neither unzip nor python3 is installed; one is needed to unpack the mod"
  fi

  if [ -n "${HERDR_APP_HOME:-}" ]; then
    herdr_home=$HERDR_APP_HOME
    case "$herdr_home" in
      /*) ;;
      *) fail "HERDR_APP_HOME must be an absolute path (it is $herdr_home)" ;;
    esac
  else
    case "${HOME:-}" in
      /*) ;;
      *) fail "HOME is not set to an absolute path; set it, or set HERDR_APP_HOME to your Herdr home" ;;
    esac
    herdr_home="$HOME/.config/herdr-app"
  fi
  target="$herdr_home/mods/herdr-voice"

  downloads=''
  stage=''
  replaced=''
  swapped=''
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM

  if [ -n "${HERDR_VOICE_INSTALL_BASE:-}" ]; then say "Using HERDR_VOICE_INSTALL_BASE=$base (for tests only)"; fi
  say "Installing herdr-voice $version into $target"
  downloads=$(mktemp -d)
  fetch "$base/$zip" "$downloads/$zip"
  fetch "$base/SHA256SUMS" "$downloads/SHA256SUMS"

  expected=$(awk -v f="$zip" '$2 == f || $2 == "*" f { print $1; exit }' "$downloads/SHA256SUMS")
  if [ -z "$expected" ]; then fail "SHA256SUMS has no line for $zip; nothing was installed"; fi
  actual=$(sha "$downloads/$zip" | awk '{ print $1 }')
  if [ "$actual" != "$expected" ]; then
    fail "the checksum of $zip does not match SHA256SUMS (expected $expected, got $actual); nothing was installed"
  fi
  say "Checksum matches SHA256SUMS."
  provenance "$downloads/$zip"

  mkdir -p "$herdr_home/mods"
  stage=$(mktemp -d "$herdr_home/.herdr-voice-install.XXXXXX")
  unpack "$downloads/$zip" "$stage/herdr-voice"
  if ! herdr-app check "$stage/herdr-voice"; then
    fail "herdr-app check failed on the new mod; nothing was changed"
  fi

  # The swap: two renames that no signal may split. Until it is done, cleanup keeps or restores the old install.
  trap '' HUP INT TERM
  if [ -e "$target" ] || [ -L "$target" ]; then
    if ! mv "$target" "$stage/previous"; then fail "could not move the old mod out of $target; nothing was changed"; fi
    replaced=1
  fi
  if ! mv "$stage/herdr-voice" "$target"; then fail "could not move the new mod into $target"; fi
  swapped=1
  trap 'exit 1' HUP INT TERM
  if [ -n "$replaced" ]; then say "Replaced the herdr-voice that was in $target."; fi

  say ""
  say "herdr-voice $version is installed. Next:"
  say "  1. Restart Herdr App."
  say "  2. Open the palette and run \"Voice: setup\". It installs Earful, the local dictation service, and a speech model."
  if [ -e /etc/NIXOS ]; then
    say ""
    say "On NixOS, the Earful that setup downloads cannot find libasound.so.2. Install Earful with Nix first and keep it"
    say "on PATH; setup then uses it. It builds from source, which takes a few minutes, and runs on the CPU only:"
    say "  nix profile install github:$repo/earful-v$earful_version#earful"
  fi
}

say() {
  printf '%s\n' "$1"
}

fail() {
  printf 'herdr-voice install: %s\n' "$1" >&2
  exit 1
}

# Downloads $1 to $2 over HTTPS only (or http too, for tests).
fetch() {
  if ! curl -fsSL --proto "$protocols" --tlsv1.2 --retry 2 -o "$2" "$1"; then
    fail "could not download $1; nothing was installed"
  fi
}

# Checks the zip's build provenance with gh 2.49 or newer when it is logged in; never required.
provenance() {
  if ! command -v gh >/dev/null 2>&1; then
    say "Build provenance not checked: gh is not installed (optional)."
    return 0
  fi
  if [ "${HERDR_VOICE_SKIP_PROVENANCE:-}" = 1 ]; then
    say "Build provenance not checked: HERDR_VOICE_SKIP_PROVENANCE=1."
    return 0
  fi
  gh_version=$(gh --version 2>/dev/null | awk 'NR == 1 { print $3 }')
  gh_major=${gh_version%%.*}
  gh_minor=${gh_version#*.}
  gh_minor=${gh_minor%%.*}
  case "$gh_major$gh_minor" in
    '' | *[!0-9]*)
      say "Build provenance not checked: cannot read gh's version (optional)."
      return 0
      ;;
  esac
  if [ "$gh_major" -lt 2 ] || { [ "$gh_major" -eq 2 ] && [ "$gh_minor" -lt 49 ]; }; then
    say "Build provenance not checked: gh $gh_version is older than 2.49 (optional)."
    return 0
  fi
  if ! gh auth status --hostname github.com >/dev/null 2>&1; then
    say "Build provenance not checked: gh is not logged in (optional)."
    return 0
  fi
  say "Checking the build provenance with gh attestation verify..."
  if ! gh attestation verify "$1" -R "$repo" --hostname github.com >/dev/null; then
    fail "could not verify the build provenance of $zip (gh's error is above); nothing was installed. To install without this check (the checksum is still checked), run it again with HERDR_VOICE_SKIP_PROVENANCE=1, for example: curl -fsSL https://github.com/$repo/releases/latest/download/install.sh | HERDR_VOICE_SKIP_PROVENANCE=1 sh"
  fi
  say "Build provenance verified."
}

# Removes the download folder and the folder the new mod was unpacked into, which holds the old install after a
# swap. If the old install was moved there and the swap did not finish, it goes back to its place when that is free, or
# stays where it is. Without `replaced`, `previous` can only be a partial copy (a first move across filesystems that
# failed), and the original is still in place.
cleanup() {
  trap '' HUP INT TERM
  if [ -n "$downloads" ]; then rm -rf -- "$downloads"; fi
  if [ -n "$stage" ] && [ -n "$replaced" ] && [ -z "$swapped" ]; then
    if [ ! -e "$target" ] && [ ! -L "$target" ] && mv "$stage/previous" "$target"; then
      printf 'herdr-voice install: the old install is back in %s\n' "$target" >&2
    else
      printf 'herdr-voice install: the old install is kept in %s; move it back to %s yourself\n' "$stage/previous" "$target" >&2
      return 0
    fi
  fi
  if [ -n "$stage" ]; then rm -rf -- "$stage"; fi
}

main "$@"
