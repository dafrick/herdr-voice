# Pinned herdr-app and herdr-core release binaries (design 1 and 3).
#
# The tarballs come from releases.herdr.dev; the sha256 values are the ones in each release's manifest.json
# (https://releases.herdr.dev/app/<version>/manifest.json, .../core/<version>/manifest.json). The releases are not
# signed, so the manifest hash is all there is to check. Bump the version and both hashes together.
{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  vulkan-loader,
  libGL,
  wayland,
  libxkbcommon,
  libxcb,
  libx11,
  fontconfig,
  freetype,
}:
let
  arch =
    {
      x86_64-linux = "linux-x86_64";
      aarch64-linux = "linux-aarch64";
    }
    .${stdenv.hostPlatform.system}
      or (throw "herdr: no pinned release for ${stdenv.hostPlatform.system}");

  app = {
    version = "0.1.21";
    sha256 = {
      linux-x86_64 = "bcd5055b2309268cdd9e7fa4b6ddfa3e3abc5c6ffb133dcbe61cea44a4a51d35";
      linux-aarch64 = "cf5f607729cbd2a67142ceeadfb0806cef07c7367e4e87dc3800e53efb8bbfa2";
    };
  };
  core = {
    version = "0.1.23";
    sha256 = {
      linux-x86_64 = "c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d";
      linux-aarch64 = "7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d";
    };
  };

  # Loaded with dlopen at run time, so autoPatchelfHook cannot see them: Vulkan, EGL, Wayland, X11, fonts.
  # runtimeDependencies adds them to the binary's RUNPATH.
  runtimeLibs = [
    vulkan-loader
    libGL
    wayland
    libxkbcommon
    libxcb
    libx11
    fontconfig
    freetype
  ];

  meta = {
    homepage = "https://herdr.dev";
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
  };
in
{
  herdr-app = stdenv.mkDerivation {
    pname = "herdr-app";
    inherit (app) version;
    src = fetchurl {
      # Bare URL, no ?src= query (research-herdr).
      url = "https://releases.herdr.dev/app/${app.version}/herdr-app-${arch}.tar.gz";
      sha256 = app.sha256.${arch};
    };
    sourceRoot = "herdr-app";
    nativeBuildInputs = [ autoPatchelfHook ];
    buildInputs = [
      stdenv.cc.cc.lib
      libxkbcommon
      libxcb
    ];
    # getLib: the library output, not e.g. fontconfig's default `bin` output, so RUNPATH points at real lib folders.
    runtimeDependencies = map lib.getLib runtimeLibs;
    installPhase = ''
      runHook preInstall
      mkdir -p $out/libexec/herdr-app $out/bin
      cp -r . $out/libexec/herdr-app/
      # A symlink, not a wrapper: no LD_LIBRARY_PATH leaks into the terminals and agents herdr-app starts.
      ln -s ../libexec/herdr-app/herdr-app $out/bin/herdr-app
      runHook postInstall
    '';
    meta = meta // {
      description = "herdr-app ${app.version}, pinned release binary";
      mainProgram = "herdr-app";
    };
  };

  # Statically linked; nothing to patch.
  herdr-core = stdenv.mkDerivation {
    pname = "herdr-core";
    inherit (core) version;
    src = fetchurl {
      url = "https://releases.herdr.dev/core/${core.version}/herdr-core-${arch}.tar.gz";
      sha256 = core.sha256.${arch};
    };
    sourceRoot = ".";
    dontStrip = true;
    installPhase = ''
      runHook preInstall
      install -Dm755 herdr-core $out/bin/herdr-core
      # The tarball has no `hc`; herdr's docs and the sandbox script call it by that name.
      ln -s herdr-core $out/bin/hc
      runHook postInstall
    '';
    meta = meta // {
      description = "herdr-core ${core.version}, pinned release binary (also as hc)";
      mainProgram = "herdr-core";
    };
  };
}
