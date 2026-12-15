# The one development environment (ADR 0019, design 1 and 2i). CI runs `nix develop -c just <recipe>` in it.
{
  lib,
  stdenv,
  mkShell,
  rustToolchain,
  herdr,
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
  cargo-vet,
  gitleaks,
  zizmor,
  lefthook,
  openspec,
  git,
  ffmpeg,
  weston,
  xwayland,
  imagemagick,
  uv,
  python3,
  mesa,
}:
let
  isLinux = stdenv.hostPlatform.isLinux;
  # Lavapipe, Mesa's CPU Vulkan driver, for journeys and CI where there is no GPU.
  lvpIcd = "${mesa}/share/vulkan/icd.d/lvp_icd.${stdenv.hostPlatform.uname.processor}.json";
in
mkShell {
  name = "herdr-voice";
  # bindgenHook sets LIBCLANG_PATH and BINDGEN_EXTRA_CLANG_ARGS for whisper-rs-sys.
  nativeBuildInputs = [
    rustToolchain
    rustPlatform.bindgenHook
    cmake
    pkg-config
  ];

  packages = [
    # Vulkan backend of whisper.cpp (feature `vulkan`); glslc comes from shaderc.
    vulkan-headers
    vulkan-loader
    shaderc
    spirv-headers

    nodejs_24
    pnpm
    just
    cargo-deny
    cargo-vet
    gitleaks
    zizmor
    lefthook
    openspec
    git
    ffmpeg
    uv
    python3
  ]
  ++ lib.optionals isLinux [
    alsa-lib
    # Journeys: the herdr-app sandbox runs a headless Weston with Xwayland, ImageMagick for screenshots, and
    # sandbox-input.py through uv.
    weston
    xwayland
    imagemagick
    mesa
    herdr.herdr-app
    herdr.herdr-core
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
    # cargo does not set an rpath, so binaries built here (Earful) find ALSA and the Vulkan loader through this.
    LD_LIBRARY_PATH = lib.makeLibraryPath [
      alsa-lib
      vulkan-loader
    ];
  };

  shellHook = ''
    # Root of the working tree; recipes that start Earful or herdr-app point the XDG folders below
    # $HERDR_VOICE_DEV_DIR (design 2i), and `just dev-clean` removes it.
    HERDR_VOICE_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
    export HERDR_VOICE_ROOT
    export HERDR_VOICE_DEV_DIR="$HERDR_VOICE_ROOT/.dev"
  '';
}
