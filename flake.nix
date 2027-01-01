{
  description = "herdr-voice: Earful and the herdr-voice mod, built and checked in one environment (ADR 0019)";

  inputs = {
    # Stable channel; Dependabot's `nix` ecosystem proposes newer inputs weekly (design 1, 2b).
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # Our CLI checker (ADR 0004), a repo of its own. A new version can add rules, so it is pinned and moved on purpose.
    clerical = {
      url = "github:dafrick/clerical/ac3dd6d66595dbc96323123eaa66c793b15e62e2";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.rust-overlay.follows = "rust-overlay";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
      clerical,
    }:
    let
      lib = nixpkgs.lib;
      # Linux is the full environment. aarch64-darwin gets the shell for building and checking only:
      # no herdr-app, no journeys, no ALSA (ADR 0023, ADR 0019).
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems =
        f:
        lib.genAttrs systems (
          system:
          f (
            import nixpkgs {
              inherit system;
              overlays = [ rust-overlay.overlays.default ];
            }
          )
        );
      # The one toolchain, from rust-toolchain.toml (also read by rustup on the manual path).
      rustToolchainFor = pkgs: pkgs.rust-bin.fromRustupToolchainFile ./rust-toolchain.toml;
    in
    {
      packages = forAllSystems (
        pkgs:
        lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          inherit (pkgs.callPackage ./nix/herdr.nix { }) herdr-app herdr-core;
        }
        // {
          # Earful from this repo's source, CPU only, for the architecture's baseline (nix/earful.nix has the
          # overrides); `nix flake check` builds it.
          earful = pkgs.callPackage ./nix/earful.nix { rustToolchain = rustToolchainFor pkgs; };
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.callPackage ./nix/shell.nix {
          rustToolchain = rustToolchainFor pkgs;
          herdr = self.packages.${pkgs.stdenv.hostPlatform.system};
          # Built here, as no cache has it; its own CI runs its tests.
          clerical = clerical.packages.${pkgs.stdenv.hostPlatform.system}.default.overrideAttrs {
            doCheck = false;
          };
        };
      });

      # `nix flake check` builds Earful, the pinned binaries and the shell, so a broken build or pin fails there.
      checks = forAllSystems (
        pkgs:
        let
          # A package's speech engine workers (isolate-speech-engine design 5 and 9): `names` are exactly the builds
          # in $out/libexec/earful/, beside nothing but their list; the list matches them; and the CPU worker reports,
          # confined, in an empty environment as the service starts it (design 3), the package's version.
          workers = earful: names: ''
            (cd ${earful}/libexec/earful && sha256sum -c --strict earful-transcribe.sha256)
            test "$(cut -d' ' -f3 ${earful}/libexec/earful/earful-transcribe.sha256 | tr '\n' ' ')" = "${lib.concatStringsSep " " names} "
            test "$(LC_ALL=C ls ${earful}/libexec/earful | tr '\n' ' ')" = "${lib.concatStringsSep " " names} earful-transcribe.sha256 "
            mkdir -p models
            env -i ${earful}/libexec/earful/earful-transcribe --service-pid $$ --models "$PWD/models" --report > report.json
            jq -e '.type == "ready" and .version == "${earful.version}"' report.json
          '';
        in
        self.packages.${pkgs.stdenv.hostPlatform.system}
        // {
          devShell = self.devShells.${pkgs.stdenv.hostPlatform.system}.default;
          # The package runs and is the workspace's version, with no engine of its own; its speech engine worker, with
          # ggml's CPU backend linked in, is where the service looks for it, listed with its hash, and reports,
          # confined, the same version, which `earful version --json` shows pinned.
          earful-version =
            let
              earful = self.packages.${pkgs.stdenv.hostPlatform.system}.earful;
            in
            pkgs.runCommand "earful-version" { nativeBuildInputs = [ pkgs.jq ]; } ''
              # The worker's report needs a models folder; the build sandbox's HOME is not writable.
              XDG_DATA_HOME="$PWD/data" ${lib.getExe earful} version --json > version.json
              jq -e '.version == "${earful.version}" and (has("cpu_features") | not)' version.json
              jq -e '.worker.builds.cpu.cpu_features | type == "array"' version.json
              # Its worker found in ../libexec/earful/, pinned to the list, of the same version (design 5, 13).
              jq -e '.worker.pinned == true and .worker.builds.cpu.version == "${earful.version}"' version.json
              ${workers earful [ "earful-transcribe" ]}
              touch $out
            '';
          # The package with `vulkan = true`: a CPU service, its two workers, listed, and the CPU one a real CPU build (cargo
          # unifies features within one run, the trap nix/earful.nix's second run avoids): no libvulkan, and the CPU
          # build's write filter in its report. The Vulkan worker refuses to run without a GPU, so only its library.
          earful-vulkan-workers =
            let
              earful = self.packages.${pkgs.stdenv.hostPlatform.system}.earful.override { vulkan = true; };
            in
            pkgs.runCommand "earful-vulkan-workers"
              {
                nativeBuildInputs = [
                  pkgs.jq
                  pkgs.binutils
                ];
              }
              ''
                ${workers earful [
                  "earful-transcribe"
                  "earful-transcribe-vulkan"
                ]}
                jq -e '.sandbox.confined | index("writes")' report.json
                # Not `! readelf … | grep`: `set -e` ignores a command negated with `!`, so that line could not fail.
                if readelf -d ${earful}/libexec/earful/earful-transcribe | grep -qF libvulkan; then
                  echo "earful-transcribe links libvulkan: it is a Vulkan build, not a CPU one" >&2
                  exit 1
                fi
                readelf -d ${earful}/libexec/earful/earful-transcribe-vulkan | grep -F '[libvulkan.so.1]'
                # Only the Vulkan worker loads a GPU driver, never the service (isolate-speech-engine design 2a, 8).
                if readelf -d ${earful}/bin/earful | grep -qF libvulkan; then
                  echo "earful links libvulkan: the service must not load a GPU driver" >&2
                  exit 1
                fi
                touch $out
              '';
        }
      );

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
