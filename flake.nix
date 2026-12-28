{
  description = "herdr-voice: Earful, the herdr-voice mod and clerical, built and checked in one environment (ADR 0019)";

  inputs = {
    # Stable channel; Dependabot's `nix` ecosystem proposes newer inputs weekly (design 1, 2b).
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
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
        };
      });

      # `nix flake check` builds Earful, the pinned binaries and the shell, so a broken build or pin fails there.
      checks = forAllSystems (
        pkgs:
        self.packages.${pkgs.stdenv.hostPlatform.system}
        // {
          devShell = self.devShells.${pkgs.stdenv.hostPlatform.system}.default;
          # The package runs and is the workspace's version, with ggml's CPU backend linked in; its speech engine
          # worker is where the service looks for it, listed with its hash, and reports, confined, the same version.
          earful-version =
            let
              earful = self.packages.${pkgs.stdenv.hostPlatform.system}.earful;
            in
            pkgs.runCommand "earful-version" { nativeBuildInputs = [ pkgs.jq ]; } ''
              ${lib.getExe earful} version --json > version.json
              jq -e '.version == "${earful.version}" and (.cpu_features | type == "array")' version.json
              (cd ${earful}/libexec/earful && sha256sum -c --strict earful-transcribe.sha256)
              test "$(cut -d' ' -f3 ${earful}/libexec/earful/earful-transcribe.sha256)" = earful-transcribe
              mkdir models
              # In an empty environment, as the service starts it (isolate-speech-engine design 3).
              env -i ${earful}/libexec/earful/earful-transcribe --service-pid $$ --models "$PWD/models" --report > report.json
              jq -e '.type == "ready" and .version == "${earful.version}"' report.json
              touch $out
            '';
        }
      );

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
