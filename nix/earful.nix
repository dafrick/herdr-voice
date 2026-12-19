# Earful built from this repo's source (`nix build .#earful`; add-repo-foundation task 2.1, design 1 and 5).
#
# rustPlatform.buildRustPackage with the toolchain from rust-toolchain.toml, vendoring the crates from
# modules/earful/Cargo.lock (crates.io only, deny.toml), so the build itself runs offline in the sandbox.
# whisper-rs-sys builds whisper.cpp with CMake and generates its bindings with bindgen.
#
# The default is the CPU build for the architecture's baseline (on x86_64 without AVX, AVX2, FMA, F16C, BMI2, like
# the release's entry point), so it runs on every machine of that architecture. Overrides:
#   ggmlV3 = true    x86-64-v3 CPU code (about ten times faster; needs AVX2, FMA, F16C), as development builds
#   vulkan = true    whisper.cpp's Vulkan backend; links libvulkan.so.1 (vulkan-loader)
# Unlike the release tarball, this is one build that links Nix's glibc and libraries; it does not pick a variant
# at start.
{
  lib,
  stdenv,
  makeRustPlatform,
  rustToolchain,
  cmake,
  pkg-config,
  alsa-lib,
  vulkan-headers,
  vulkan-loader,
  shaderc,
  spirv-headers,
  ggmlV3 ? false,
  vulkan ? false,
}:
let
  rustPlatform = makeRustPlatform {
    cargo = rustToolchain;
    rustc = rustToolchain;
  };
  manifest = lib.importTOML ../modules/earful/Cargo.toml;
  # ggml's x86 options for the chosen level; CMake ignores them elsewhere. Set here, they win over .cargo/config.toml's
  # [env], which only fills variables that are unset.
  ggmlX86 = [
    "GGML_SSE42"
    "GGML_AVX"
    "GGML_AVX2"
    "GGML_FMA"
    "GGML_F16C"
    "GGML_BMI2"
  ];
in
rustPlatform.buildRustPackage {
  pname = "earful";
  inherit (manifest.workspace.package) version;

  # Only what the build reads: Earful's workspace and the root Cargo settings next to it.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../.cargo/config.toml
      ../modules/earful/Cargo.toml
      ../modules/earful/Cargo.lock
      ../modules/earful/crates
      ../modules/earful/tests
      ../modules/earful/THIRD-PARTY-NOTICES
      ../LICENSE
    ];
  };
  cargoRoot = "modules/earful";
  buildAndTestSubdir = "modules/earful";
  cargoLock.lockFile = ../modules/earful/Cargo.lock;

  cargoBuildFlags = [
    "--package"
    "earful"
    "--bin"
    "earful"
  ];
  buildFeatures = lib.optional vulkan "vulkan";

  nativeBuildInputs = [
    cmake
    pkg-config
    rustPlatform.bindgenHook
  ]
  ++ lib.optional vulkan shaderc;
  buildInputs =
    lib.optional stdenv.hostPlatform.isLinux alsa-lib
    ++ lib.optionals vulkan [
      vulkan-headers
      vulkan-loader
      spirv-headers
    ];
  # CMake is for whisper-rs-sys's build script, not for this package's own configure phase.
  dontUseCmakeConfigure = true;
  # Build the C libraries the crates vendor (AWS-LC for rustls) from their pinned sources, as the release does,
  # rather than nixpkgs' versions, which need not match what the crates were written against.
  dontCargoUseSystemLibs = true;

  env = {
    # Panic messages name the standard library's source files; without this they are /nix/store paths into the
    # toolchain (rust-src), which would make rustc, cargo and the C compiler runtime dependencies.
    RUSTFLAGS = "--remap-path-prefix=${rustToolchain}=/rustc";
    GGML_NATIVE = "OFF";
    # Never link a system AWS-LC that aws-lc-sys might detect; build the bundled source (harden-dependency-use
    # design 1). `dontCargoUseSystemLibs` only stops nixpkgs from forcing the system one.
    AWS_LC_SYS_USE_SYSTEM = "0";
    # ggml's own thread pool, as in the release builds (design 5).
    GGML_OPENMP = "OFF";
  }
  // lib.genAttrs ggmlX86 (_: if ggmlV3 then "ON" else "OFF");

  # The same for the build folder (the vendored crates and whisper.cpp's sources); it is no store path, but the
  # binary should not name where it was built.
  preBuild = ''
    export RUSTFLAGS="$RUSTFLAGS --remap-path-prefix=$NIX_BUILD_TOP=/build"
  '';
  # The runtime closure is glibc, the C++ runtime and alsa-lib (and the Vulkan loader), about 70 MiB; a path into the
  # toolchain or the compiler would bring in over a GiB.
  disallowedReferences = [
    rustToolchain
    stdenv.cc
    stdenv.cc.cc
    stdenv.cc.bintools
  ];

  # The tests need a loopback network, herdr-core and test mode; `just check` runs them in the dev shell.
  doCheck = false;

  # Anyone who passes the binary on (a binary cache, say) passes on these too. THIRD-PARTY-NOTICES is written for the
  # release build: this one links the C++ runtime of Nix's compiler dynamically instead of zig's libc++, and needs
  # the Vulkan headers only with `vulkan = true`; the rest is the same code.
  postInstall = ''
    install -Dm644 LICENSE "$out/share/doc/earful/LICENSE"
    install -Dm644 modules/earful/THIRD-PARTY-NOTICES "$out/share/doc/earful/THIRD-PARTY-NOTICES"
  '';

  meta = {
    description = "Earful, the local dictation service behind herdr-voice";
    homepage = "https://github.com/dafrick/herdr-voice";
    # Earful's own licence first, then those of what is compiled in (THIRD-PARTY-NOTICES lists which is whose).
    # Not in nixpkgs' list: CDLA-Permissive-2.0 (webpki-roots' data).
    license = with lib.licenses; [
      asl20
      llvm-exception
      mit
      isc
      bsd0
      bsd2
      bsd3
      ncsa
      unicode-30
      unlicense
      zlib
    ];
    mainProgram = "earful";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
