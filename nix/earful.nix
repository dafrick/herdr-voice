# Earful built from this repo's source (`nix build .#earful`; add-repo-foundation task 2.1, design 1 and 5).
#
# rustPlatform.buildRustPackage with the toolchain from rust-toolchain.toml, vendoring the crates from
# modules/earful/Cargo.lock (crates.io only, deny.toml), so the build itself runs offline in the sandbox.
# transcribe-cpp-sys builds transcribe.cpp and its ggml with CMake; it ships its bindings, so no bindgen runs.
#
# The default is the CPU build for the architecture's baseline (on x86_64 without AVX, AVX2, FMA, F16C, BMI2, like
# the release's entry point), so it runs on every machine of that architecture. Overrides:
#   ggmlV3 = true    x86-64-v3 CPU code (about ten times faster; needs AVX2, FMA, F16C), as development builds
#   vulkan = true    the engine's Vulkan backend; links libvulkan.so.1 (vulkan-loader)
# Unlike the release tarball, this is one build that links Nix's glibc and libraries; it does not pick a variant
# at start.
#
# The speech engine worker (isolate-speech-engine design 9) is installed beside it, where the service looks for it:
# $out/libexec/earful/earful-transcribe at the chosen CPU level, and with `vulkan = true` also
# earful-transcribe-vulkan. Cargo unifies features within one build, so with Vulkan the main build makes the Vulkan
# worker, and a second build makes the service and the CPU worker without it, so the service links no Vulkan
# loader. earful-transcribe.sha256 lists their
# hashes, written after the fixup phase has stripped and patched them, so the service runs only these builds
# (design 5, "Pinned builds").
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
  # ggml's x86 options for the chosen level; ggml ignores them elsewhere (switch-to-transcribe-cpp design 3).
  ggmlX86 = [
    "GGML_SSE42"
    "GGML_AVX"
    "GGML_AVX2"
    "GGML_FMA"
    "GGML_F16C"
    "GGML_BMI2"
  ];
  # transcribe-cpp-sys passes only TRANSCRIBE_CMAKE_ARGS to CMake, never GGML_* variables. Set here, it wins over
  # .cargo/config.toml's [env], which only fills variables that are unset. No -march=native, no OpenMP (ggml's own
  # thread pool, as in the release builds), no compiler cache.
  cmakeArgs = [
    "-DGGML_NATIVE=OFF"
    "-DGGML_OPENMP=OFF"
    "-DGGML_CCACHE=OFF"
  ]
  ++ lib.optional (stdenv.hostPlatform.isx86_64 && !ggmlV3) "-DTRANSCRIBE_X86_CONSERVATIVE=ON"
  ++ lib.optionals stdenv.hostPlatform.isx86_64 (
    map (k: "-D${k}=${if ggmlV3 then "ON" else "OFF"}") ggmlX86
  );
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
    "--package"
    "earful-transcribe"
    "--bin"
    "earful-transcribe"
  ];
  # With Vulkan: the service's own backend (until it drops the engine, isolate-speech-engine task 4.4) and the
  # Vulkan worker; postBuild makes the CPU worker.
  buildFeatures = lib.optionals vulkan [
    "earful/vulkan"
    "earful-transcribe/vulkan"
  ];

  nativeBuildInputs = [
    cmake
    pkg-config
  ]
  ++ lib.optional vulkan shaderc;
  buildInputs =
    lib.optional stdenv.hostPlatform.isLinux alsa-lib
    ++ lib.optionals vulkan [
      vulkan-headers
      vulkan-loader
      spirv-headers
    ];
  # CMake is for transcribe-cpp-sys's build script, not for this package's own configure phase.
  dontUseCmakeConfigure = true;
  # Build the C libraries the crates vendor (AWS-LC for rustls) from their pinned sources, as the release does,
  # rather than nixpkgs' versions, which need not match what the crates were written against.
  dontCargoUseSystemLibs = true;

  env = {
    # Panic messages name the standard library's source files; without this they are /nix/store paths into the
    # toolchain (rust-src), which would make rustc, cargo and the C compiler runtime dependencies.
    RUSTFLAGS = "--remap-path-prefix=${rustToolchain}=/rustc";
    TRANSCRIBE_CMAKE_ARGS = lib.concatStringsSep " " cmakeArgs;
    # Never link a system AWS-LC that aws-lc-sys might detect; build the bundled source (harden-dependency-use
    # design 1). `dontCargoUseSystemLibs` only stops nixpkgs from forcing the system one.
    AWS_LC_SYS_USE_SYSTEM = "0";
  };

  # The same for the build folder (the vendored crates and transcribe.cpp's sources); it is no store path, but the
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

  # The CPU builds beside the Vulkan worker: the same flags and environment as the build above, without its
  # features, in their own target folder. The service is one of them: only the Vulkan worker loads a GPU driver, never
  # the service (isolate-speech-engine design 2a, 8), so its `earful` replaces the Vulkan one, and the CPU worker
  # comes from the same run. Each package lists its own workers' bytes.
  postBuild = lib.optionalString vulkan ''
    (
      cd modules/earful
      cargo build -j "$NIX_BUILD_CORES" --frozen --release --target-dir target-cpu \
        --package earful --bin earful --package earful-transcribe --bin earful-transcribe
    )
  '';

  # The tests need a loopback network, herdr-core and test mode; `just check` runs them in the dev shell.
  doCheck = false;

  # Anyone who passes the binary on (a binary cache, say) passes on these too. THIRD-PARTY-NOTICES is written for the
  # release build: this one links the C++ runtime of Nix's compiler dynamically instead of zig's libc++, and needs
  # the Vulkan headers only with `vulkan = true`; the rest is the same code.
  postInstall = ''
    mkdir -p "$out/libexec/earful"
  ''
  + (
    if vulkan then
      ''
        mv "$out/bin/earful-transcribe" "$out/libexec/earful/earful-transcribe-vulkan"
        install -Dm755 modules/earful/target-cpu/release/earful-transcribe "$out/libexec/earful/earful-transcribe"
        install -Dm755 modules/earful/target-cpu/release/earful "$out/bin/earful"
      ''
    else
      ''
        mv "$out/bin/earful-transcribe" "$out/libexec/earful/earful-transcribe"
      ''
  )
  + ''
    install -Dm644 LICENSE "$out/share/doc/earful/LICENSE"
    install -Dm644 modules/earful/THIRD-PARTY-NOTICES "$out/share/doc/earful/THIRD-PARTY-NOTICES"
  '';
  # The hashes of the files as installed: after the fixup phase has stripped them and shrunk their RUNPATH.
  postFixup = ''
    (cd "$out/libexec/earful" && sha256sum earful-transcribe${lib.optionalString vulkan " earful-transcribe-vulkan"} > earful-transcribe.sha256)
    chmod 444 "$out/libexec/earful/earful-transcribe.sha256"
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
      zlib
    ];
    mainProgram = "earful";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
