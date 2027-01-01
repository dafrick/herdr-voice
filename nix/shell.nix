# The one development environment (ADR 0019, design 1 and 2i). CI runs `nix develop -c just <recipe>` in it.
{
  lib,
  stdenv,
  mkShell,
  rustToolchain,
  herdr,
  clerical,
  rustPlatform,
  cmake,
  pkg-config,
  alsa-lib,
  vulkan-headers,
  vulkan-loader,
  shaderc,
  spirv-headers,
  nodejs_24,
  pnpm,
  just,
  cargo-deny,
  cargo-about,
  cargo-vet,
  cargo-fuzz,
  gitleaks,
  zizmor,
  lefthook,
  openspec,
  git,
  ffmpeg,
  weston,
  xwayland,
  xvfb,
  imagemagick,
  stress-ng,
  uv,
  python3,
  mesa,
  dejavu_fonts,
  jetbrains-mono,
  excalifont,
  cargo-zigbuild,
  zig,
  gh,
  zip,
  unzip,
  shellcheck,
  openssh,
}:
let
  isLinux = stdenv.hostPlatform.isLinux;
  # Mesa's Vulkan driver manifests: lavapipe and the hardware drivers (radeon, intel, nouveau, ...).
  mesaIcdDir = "${mesa}/share/vulkan/icd.d";
  # Lavapipe, Mesa's CPU Vulkan driver, for journeys and CI where there is no GPU.
  lvpIcd = "${mesaIcdDir}/lvp_icd.${stdenv.hostPlatform.uname.processor}.json";
in
mkShell {
  name = "herdr-voice";
  # bindgenHook sets LIBCLANG_PATH and BINDGEN_EXTRA_CLANG_ARGS for any build script that runs bindgen; Earful's
  # release refuses one (switch-to-transcribe-cpp design 3), transcribe-cpp-sys ships its bindings.
  nativeBuildInputs = [
    rustToolchain
    rustPlatform.bindgenHook
    cmake
    pkg-config
  ];

  packages = [
    # The engine's Vulkan backend (feature `vulkan`); glslc comes from shaderc.
    vulkan-headers
    vulkan-loader
    shaderc
    spirv-headers

    nodejs_24
    pnpm
    just
    cargo-deny
    # Third-party notices of the Earful release (scripts/notices.ts).
    cargo-about
    cargo-vet
    # The protocol parser's fuzz targets (`just earful-fuzz-run`, modules/earful/fuzz), on the pinned stable
    # toolchain with `--sanitizer none`.
    cargo-fuzz
    gitleaks
    zizmor
    lefthook
    openspec
    # Checks the earful CLI (`just cli-check`).
    clerical
    git
    ffmpeg
    uv
    python3
    # Releases (scripts/release.ts, design 5): zig links Earful against glibc 2.35 through cargo-zigbuild; gh
    # creates the GitHub release; zip and unzip pack and list the mod.
    cargo-zigbuild
    zig
    gh
    zip
    unzip
    # The mod release's install.sh (`installer-check`, add-curl-installer design 4).
    shellcheck
    # The nightly performance nights' signatures: `ssh-keygen -Y verify` in perf-ingest.yml and its tests, and
    # `-Y sign` on the machine (nightly-performance design 10a).
    openssh
  ]
  ++ lib.optionals isLinux [
    alsa-lib
    # Journeys: the herdr-app sandbox runs a headless Weston with Xwayland, ImageMagick for screenshots, and
    # sandbox-input.py through uv.
    weston
    xwayland
    # Earful's X11 clipboard test (tests/x11_clipboard.rs) runs a real X server.
    xvfb
    imagemagick
    mesa
    herdr.herdr-app
    herdr.herdr-core
    # `just journey-stress-run` loads the machine with it (#47); nothing in `just check` uses it.
    stress-ng
  ];

  env = {
    DO_NOT_TRACK = "1";
    HERDR_TELEMETRY = "0";
    # Only the Playwright Test runner is used, never its browsers (research-ci).
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
    # uv uses the shell's Python instead of downloading one (downloaded Pythons do not run on NixOS).
    UV_PYTHON_DOWNLOADS = "never";
    UV_PYTHON = "${python3}/bin/python3";
  }
  // lib.optionalAttrs isLinux {
    # Recipes that run journeys set VK_ICD_FILENAMES to this; the shell itself leaves the real GPU driver alone.
    EARFUL_JOURNEY_VK_ICD = lvpIcd;
    # The font of the captions on journey GIFs, pinned so the GIFs are the same on every machine.
    EARFUL_JOURNEY_FONT = "${dejavu_fonts}/share/fonts/truetype/DejaVuSans.ttf";
    # herdr's terminal font, for the header of the social pictures, pinned the same way.
    EARFUL_JOURNEY_MONO_FONT = "${jetbrains-mono}/share/fonts/truetype/JetBrainsMono-Regular.ttf";
    EARFUL_JOURNEY_MONO_BOLD_FONT = "${jetbrains-mono}/share/fonts/truetype/JetBrainsMono-Bold.ttf";
    # The handwritten labels of a board picture (the gallery card): Excalifont's Latin file, pinned the same way.
    EARFUL_JOURNEY_HAND_FONT = "${excalifont}/share/fonts/ttf/Excalifont-Regular-a88b72a24fb54c9f94e3b5fdaa7481c9.ttf";
    # The linux-hardware dev container sets EARFUL_VK_USE_NIX_MESA=1, because its Ubuntu base has no Vulkan driver;
    # the shell then points the loader at Mesa's hardware drivers from here (not lavapipe). Untested on real GPUs
    # (task 3.1b); NVIDIA's proprietary driver is not covered.
    EARFUL_NIX_MESA_VK_ICD_DIR = mesaIcdDir;
  };

  shellHook = ''
    # Root of the working tree; recipes that start Earful or herdr-app point the XDG folders below
    # $HERDR_VOICE_DEV_DIR (design 2i), and `just dev-clean` removes it.
    HERDR_VOICE_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
    export HERDR_VOICE_ROOT
    export HERDR_VOICE_DEV_DIR="$HERDR_VOICE_ROOT/.dev"
  ''
  + lib.optionalString isLinux ''
    if [ "''${EARFUL_VK_USE_NIX_MESA:-}" = 1 ]; then
      VK_ICD_FILENAMES="$(find "$EARFUL_NIX_MESA_VK_ICD_DIR" -name '*.json' ! -name 'lvp_*' | sort | paste -sd:)"
      export VK_ICD_FILENAMES
    fi
  '';
}
