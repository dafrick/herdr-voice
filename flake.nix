{
  description = "herdr-voice: Earful, the herdr-voice mod and clerical, built and checked in one environment (ADR 0019)";

  inputs = {
    # Stable channel; the weekly `Flake update` workflow reports newer inputs in an issue (design 1, 2b).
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
      # no herdr-app, no journeys, no ALSA (ADR 0017, ADR 0019).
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
        # TODO(add-repo-foundation 4.3, PR 1e): add `earful`, built from modules/earful/ with the toolchain from
        # rust-toolchain.toml (rustPlatform.buildRustPackage with that rustc/cargo), e.g.
        #   // { earful = pkgs.callPackage ./nix/earful.nix { rustToolchain = rustToolchainFor pkgs; }; }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.callPackage ./nix/shell.nix {
          rustToolchain = rustToolchainFor pkgs;
          herdr = self.packages.${pkgs.stdenv.hostPlatform.system};
        };
      });

      # `nix flake check` builds the pinned binaries and the shell, so a broken pin fails there.
      checks = forAllSystems (
        pkgs:
        self.packages.${pkgs.stdenv.hostPlatform.system}
        // {
          devShell = self.devShells.${pkgs.stdenv.hostPlatform.system}.default;
        }
      );

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
