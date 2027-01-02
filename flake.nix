{
  description = "Artery — a zero-Rust Blood Wayland compositor built on Vein with a web-engine desktop shell";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachSystem [ "x86_64-linux" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };

        # ------------------------------------------------------------------
        # WPE WebKit (optional — only built by `.#wpe` / `.#wpewebkit`).
        # ------------------------------------------------------------------
        wpewebkitVersion = "2.54.3";
        wpewebkit = assert pkgs.lib.assertMsg
          (wpewebkitVersion == pkgs.webkitgtk_6_0.version)
          "wpewebkit pins WebKit ${wpewebkitVersion}, but nixpkgs' webkitgtk is ${pkgs.webkitgtk_6_0.version}: bump wpewebkitVersion together with nixpkgs.";
        (pkgs.webkitgtk_6_0.overrideAttrs (old: {
          name = "wpewebkit-${wpewebkitVersion}";
          pname = "wpewebkit";
          version = wpewebkitVersion;
          outputs = [ "out" "dev" ];

          src = pkgs.fetchurl {
            url = "https://wpewebkit.org/releases/wpewebkit-${wpewebkitVersion}.tar.xz";
            hash = "sha256-eHr9Mq4j6sBhYhRlOQ9EpGLodKnrq6C2VSHXI3+opeQ=";
          };

          patches =
            let
              filtered = builtins.filter
                (p: builtins.match ".*fix-bubblewrap-paths.*" (toString p) != null)
                (old.patches or [ ]);
            in
            assert pkgs.lib.assertMsg (builtins.length filtered == 1)
              "wpewebkit: expected exactly one fix-bubblewrap-paths patch in nixpkgs' webkitgtk patches, found ${toString (builtins.length filtered)}";
            filtered;

          postPatch = ''
            patchShebangs .
          '';

          buildInputs = old.buildInputs or [ ] ++ (with pkgs; [
            libdrm
            mesa
            libglvnd
            libxkbcommon
            libinput
            udev
            wayland
            wayland-protocols
          ]);

          nativeBuildInputs = old.nativeBuildInputs or [ ] ++ (with pkgs; [
            wayland-scanner
          ]);

          cmakeFlags = [
            "-DPORT=WPE"
            "-DENABLE_WPE_PLATFORM=ON"
            "-DENABLE_WPE_LEGACY_API=OFF"
            "-DENABLE_WPE_1_1_API=OFF"
            "-DENABLE_WPE_PLATFORM_DRM=OFF"
            "-DENABLE_WPE_PLATFORM_WAYLAND=OFF"
            "-DENABLE_WPE_PLATFORM_HEADLESS=ON"
            "-DUSE_GBM=ON"
            "-DENABLE_INTROSPECTION=OFF"
            "-DENABLE_DOCUMENTATION=OFF"
            "-DENABLE_MINIBROWSER=OFF"
            "-DENABLE_WEBDRIVER=OFF"
            "-DENABLE_JOURNALD_LOG=OFF"
            "-DCMAKE_BUILD_TYPE=Release"
            "-DBWRAP_EXECUTABLE=${pkgs.bubblewrap}/bin/bwrap"
            "-DDBUS_PROXY_EXECUTABLE=${pkgs.xdg-dbus-proxy}/bin/xdg-dbus-proxy"
          ];

          meta = old.meta or { } // {
            description = "WPE WebKit — WebKit port for embedded, WPEPlatform API";
            homepage = "https://wpewebkit.org/";
          };
        }));

        # ------------------------------------------------------------------
        # CEF distribution in flattened layout for `apps/artery_shell_cef`.
        # ------------------------------------------------------------------
        cefArchiveName = pkgs.lib.removeSuffix ".tar.bz2"
          (builtins.baseNameOf pkgs.cef-binary.src.url);

        # CEF's archive.json is metadata consumed by the CEF loader: `name` is the
        # upstream archive name and `sha1` is meant to identify that archive.
        # cefDistribution is a flattened, rewritten tree in the Nix store rather
        # than the original tarball, so a digest of the upstream archive does not
        # describe this output. We therefore keep the schema-required 40-hex
        # `sha1` field zeroed (matching nixpkgs' cef-binary packaging) instead of
        # miscomputing it over a different artifact.
        cefDistribution = pkgs.runCommand "cef-flat-${pkgs.cef-binary.version}" { } ''
          set -euo pipefail
          mkdir -p $out
          shopt -s nullglob
          for entry in ${pkgs.cef-binary}/Release/* ${pkgs.cef-binary}/Resources/*; do
            base="$(basename "$entry")"
            if [ -e "$out/$base" ] || [ -L "$out/$base" ]; then
              echo "cefDistribution: basename collision for '$base' from '$entry'" >&2
              exit 1
            fi
            ln -s "$entry" "$out/$base"
          done
          for entry in include libcef_dll cmake; do
            ln -s ${pkgs.cef-binary}/$entry $out/$entry
          done
          cp ${pkgs.cef-binary}/CMakeLists.txt ${pkgs.cef-binary}/CREDITS.html $out/
          cat > $out/archive.json <<'JSON'
          ${builtins.toJSON {
            type = "minimal";
            name = cefArchiveName;
            sha1 = "0000000000000000000000000000000000000000";
          }}
          JSON
        '';

        # ------------------------------------------------------------------
        # Native C library inputs for Blood / vein / artery + shell shims.
        # ------------------------------------------------------------------
        arteryCLibs = with pkgs; [
          wayland
          wayland-protocols
          libxkbcommon
          libdrm
          mesa
          libgbm
          libglvnd
          udev
          libinput
          seatd
          libei
          pam
          libxcb
          xcbutilwm
          vulkan-headers
          vulkan-loader
          dbus
          pipewire
          gtk4
          webkitgtk_6_0
          glib
          xwayland
          zlib
        ];

        arteryCFlags = pkgs.runCommand "artery-c-flags" {
          nativeBuildInputs = [ pkgs.pkg-config ];
          buildInputs = arteryCLibs;
        } ''
          set -euo pipefail
          mkdir -p $out
          # Release builds define -DARTERY_RELEASE explicitly; debug-only escape
          # hatches (VIEWPORT_IPC_TRUST_EXE, VIEWPORT_UNSAFE_NO_CONSENT) require an
          # opt-in -DARTERY_DEBUG build without -DARTERY_RELEASE.
          cflags="-DARTERY_RELEASE"
          ldflags=""
          for pkg in wayland-server libdrm gbm egl glesv2 vulkan libseat libudev libinput xkbcommon xcb xcb-icccm xcb-ewmh xcb-xfixes xcb-composite xcb-render xcb-res dbus-1 libpipewire-0.3 gtk4 webkitgtk-6.0 glib-2.0 gobject-2.0; do
            if ! pkg-config --exists "$pkg"; then
              echo "arteryCFlags: required pkg-config package '$pkg' not found" >&2
              exit 1
            fi
            c="$(pkg-config --cflags "$pkg")"
            l="$(pkg-config --libs-only-L "$pkg")"
            if [ -n "$c" ]; then cflags="$cflags $c"; fi
            if [ -n "$l" ]; then ldflags="$ldflags $l"; fi
          done
          printf '%s' "$cflags" > $out/cflags
          printf '%s' "$ldflags" > $out/ldflags
        '';

        bloodCc = pkgs.writeShellScriptBin "blood-cc" ''
          set -euo pipefail
          extra_cflags="-DARTERY_RELEASE $(cat ${arteryCFlags}/cflags)"
          extra_ldflags="$(cat ${arteryCFlags}/ldflags)"
          is_probe=0
          is_compile_only=0
          for a in "$@"; do
            case "$a" in
              -###|--version|-v|-print-search-dirs|-dumpmachine) is_probe=1 ;;
              -c|-S|-E) is_compile_only=1 ;;
            esac
          done
          if [ "$is_probe" -eq 1 ]; then
            exec ${pkgs.llvmPackages.clang}/bin/clang "$@"
          elif [ "$is_compile_only" -eq 1 ]; then
            exec ${pkgs.llvmPackages.clang}/bin/clang -Wno-unused-command-line-argument $extra_cflags "$@"
          else
            exec ${pkgs.llvmPackages.clang}/bin/clang -Wno-unused-command-line-argument $extra_cflags "$@" $extra_ldflags
          fi
        '';

        # Runtime shared libraries dlopened by vein, artery, and shell shims.
        runtimeLibraryPath = pkgs.lib.makeLibraryPath (with pkgs; [
          vulkan-loader
          libgbm
          libglvnd
          mesa
          libxkbcommon
          wayland
          seatd
          libinput
          udev
          pam
          dbus
          pipewire
          glib
          gtk4
          webkitgtk_6_0
        ]);

        # Integration/shell test tools bundled in devShells.
        testTools = with pkgs; [
          pkg-config
          wayland-scanner
          glslang
          cmake
          ninja
          gdb
          valgrind
          clang-tools
          wayland-utils
          weston
          foot
          bashInteractive
          python3
          nodejs
          libXfixes
          libXtst
          libXi
          xdg-desktop-portal
          wl-clipboard
          shared-mime-info
          gsettings-desktop-schemas
          llvmPackages.clang
          llvmPackages.compiler-rt
          llvmPackages.lld
          bloodCc
        ];

        # Pure-data assets shared by packaged backends.
        # Legacy viewport.* names (viewport.portal, viewport-session.target,
        # viewport.1) are preserved for compatibility; mkArtery additionally
        # installs an artery.1 manpage symlink beside viewport.1.
        # data/shell/shell.md is developer documentation, not runtime UI:
        # exclude it from the installed share/viewport/shell/ tree.
        viewportAssets = pkgs.lib.fileset.toSource {
          root = ./.;
          fileset = pkgs.lib.fileset.difference
            (pkgs.lib.fileset.unions [
              ./data/shell
              ./data/portal-share/xdg-desktop-portal/portals/viewport.portal
              ./data/systemd/user/viewport-session.target
              ./data/fallback.html
              ./data/config.example.json
              ./docs/viewport.1
            ])
            ./data/shell/shell.md;
        };

        workspaceVersion = "0.13.0";

        # ------------------------------------------------------------------
        # Blood v0.0.26 toolchain & official package source (pure sandbox).
        # ------------------------------------------------------------------
        bloodOfficialSrc = pkgs.fetchurl {
          url = "https://github.com/anomalyco/blood/archive/refs/tags/v0.0.26.tar.gz";
          hash = "sha256-n4w9bMINq1jBAXJEnJfDcyjbn2oIUi2i7kOrSLlthis=";
        };

        bloodToolchain = assert pkgs.lib.assertMsg (system == "x86_64-linux")
          "bloodToolchain only supports x86_64-linux: the blood-0.0.26 release archive is an x86_64 ELF";
        pkgs.stdenv.mkDerivation {
          pname = "blood";
          version = "0.0.26";
          src = pkgs.fetchurl {
            url = "https://github.com/anomalyco/blood/releases/download/v0.0.26/blood-0.0.26-linux-x86_64.tar.gz";
            hash = "sha256-SNhVlUCDERKuNdVpnbmQ7sUXZWbu6OOsKVBf005iweY=";
          };
          nativeBuildInputs = [
            pkgs.autoPatchelfHook
            pkgs.llvmPackages.clang
            pkgs.llvmPackages.compiler-rt
            pkgs.llvmPackages.lld
          ];
          buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib ];
          dontConfigure = true;
          dontBuild = true;
          dontStrip = true;
          dontAutoPatchelf = true;
          sourceRoot = ".";
          installPhase = ''
            runHook preInstall
            mkdir -p $out/bin $out/share
            cp -r . $out/share/blood
            rm -rf $out/share/blood/std-store
            ln -s $out/share/blood/blood $out/bin/blood
            [ -x $out/share/blood/blood-dev ] && ln -s $out/share/blood/blood-dev $out/bin/blood-dev
            runHook postInstall
          '';
          postFixup = ''
            autoPatchelf $out/share/blood
            export HOME="$TMPDIR/home"
            mkdir -p "$HOME" "$TMPDIR/blood-src" "$TMPDIR/blood-db" "$TMPDIR/blood-cache"
            tar -xzf ${bloodOfficialSrc} --strip-components=1 -C "$TMPDIR/blood-src"
            (
              cd "$TMPDIR/blood-src"
              BLOOD_TOOLCHAIN=local \
              BLOOD_STD_STORE=0 \
              BLOOD_DB="$TMPDIR/blood-db" \
              BLOOD_PKG_CACHE="$TMPDIR/blood-cache" \
              BLOOD_CC="${pkgs.llvmPackages.clang}/bin/clang" \
              "$out/share/blood/blood" build --std-store "$out/share/blood/std-store"
            )
            ln -s $out/share/blood/std-store $out/std-store
          '';
        };

        # ------------------------------------------------------------------
        # Tetanus toolchain (Blood 2027.1.1) bootstrapped from official
        # Blood v0.0.30 and the published Tetanus source archive.
        # ------------------------------------------------------------------
        tetanusCommit = "73b592652375ef705452be31f54caef2fae07b81";

        tetanusSrc = pkgs.fetchurl {
          url = "https://github.com/codebam/tetanus/archive/${tetanusCommit}.tar.gz";
          hash = "sha256-Y1eztpljJ+p2W1RXxSbf4STxi6Mwnmk52uo6d4doljE=";
        };

        # Official Blood v0.0.30 release archive used as the bootstrap seed.
        blood030SeedToolchain = assert pkgs.lib.assertMsg (system == "x86_64-linux")
          "blood030SeedToolchain only supports x86_64-linux: the blood-0.0.30 release archive is an x86_64 ELF";
        pkgs.stdenv.mkDerivation {
          pname = "blood-seed";
          version = "0.0.30";
          src = pkgs.fetchurl {
            url = "https://github.com/anomalyco/blood/releases/download/v0.0.30/blood-0.0.30-linux-x86_64.tar.gz";
            hash = "sha256-Y0cJpd89zqC2kirW1IxCbP6SmH8UV8ShPmeKtJFc8as=";
          };
          nativeBuildInputs = [
            pkgs.autoPatchelfHook
            pkgs.llvmPackages.clang
            pkgs.llvmPackages.compiler-rt
            pkgs.llvmPackages.lld
          ];
          buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib ];
          dontConfigure = true;
          dontBuild = true;
          dontStrip = true;
          dontAutoPatchelf = true;
          sourceRoot = ".";
          installPhase = ''
            runHook preInstall
            mkdir -p $out/bin $out/share
            cp -r . $out/share/blood
            ln -s $out/share/blood/blood $out/bin/blood
            [ -x $out/share/blood/blood-dev ] && ln -s $out/share/blood/blood-dev $out/bin/blood-dev
            runHook postInstall
          '';
          postFixup = ''
            autoPatchelf $out/share/blood
          '';
        };

        # Pure-Nix Tetanus compiler build: bootstrap blood from the v0.0.30 seed
        # using the checkout's std/ (BLOOD_STD_STORE=0), then seal Tetanus's own
        # std-store against the freshly built compiler.
        tetanusToolchain = assert pkgs.lib.assertMsg (system == "x86_64-linux")
          "tetanusToolchain only supports x86_64-linux";
        pkgs.stdenv.mkDerivation {
          pname = "tetanus";
          version = "2027.1.1";
          src = tetanusSrc;
          nativeBuildInputs = [
            pkgs.git
            pkgs.llvmPackages.clang
            pkgs.llvmPackages.compiler-rt
            pkgs.llvmPackages.lld
          ];
          buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib ];
          dontConfigure = true;
          dontStrip = true;
          # Keep the sealed std-store byte-for-byte intact: the default fixup
          # phase would shrink RPATHs of its embedded libblood_rt_dev.so and
          # invalidate the K2 sysroot manifest.
          dontFixup = true;
          buildPhase = ''
            runHook preBuild
            export HOME="$TMPDIR/home"
            mkdir -p "$HOME" "$TMPDIR/blood-db" "$TMPDIR/blood-cache" "$TMPDIR/tetanus-out"
            export BLOOD_TOOLCHAIN=local
            export BLOOD_DB="$TMPDIR/blood-db"
            export BLOOD_PKG_CACHE="$TMPDIR/blood-cache"
            export BLOOD_CC="${pkgs.llvmPackages.clang}/bin/clang"
            export BLOOD_STD_STORE=0
            ${blood030SeedToolchain}/bin/blood build --dev --offline blood.drive.main -o "$TMPDIR/tetanus-out/blood-tetanus"
            "$TMPDIR/tetanus-out/blood-tetanus" build --std-store "$TMPDIR/tetanus-out/std-store"
            "$TMPDIR/tetanus-out/blood-tetanus" --version
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            mkdir -p $out/bin $out/share/blood
            install -m755 "$TMPDIR/tetanus-out/blood-tetanus" "$out/share/blood/blood"
            cp -a "$TMPDIR/tetanus-out/std-store" "$out/share/blood/std-store"
            ln -s "$out/share/blood/blood" $out/bin/blood
            ln -s "$out/share/blood/std-store" $out/std-store
            runHook postInstall
          '';
          meta = with pkgs.lib; {
            description = "Tetanus — Blood-language compiler with safe Rust codegen";
            platforms = platforms.linux;
            mainProgram = "blood";
          };
        };

        # Rewrite package.blood manifests for Tetanus, which retired the
        # explicit `batches:` field (package.blood at the repo keeps the
        # v0.0.26 shape for the baseline package).
        stripBloodBatches = ''
          python3 - <<'PY'
          import pathlib
          import re
          for path in pathlib.Path(".").rglob("package.blood"):
              original = path.read_text()
              lines = original.splitlines(keepends=True)
              out = []
              i = 0
              while i < len(lines):
                  if re.match(r"^    batches: \[\s*$", lines[i]):
                      depth = lines[i].count("[") - lines[i].count("]")
                      i += 1
                      while i < len(lines) and depth > 0:
                          depth += lines[i].count("[") - lines[i].count("]")
                          i += 1
                      continue
                  out.append(lines[i])
                  i += 1
              rewritten = "".join(out)
              if rewritten != original:
                  path.write_text(rewritten)
          PY
        '';

        # Shared Tetanus environment for Artery builds. A local git repository
        # at tag v2027.1.1 supplies the official .Blood packages offline, and
        # package.lock is regenerated against it in the build copy.
        tetanusArteryEnv = ''
          export HOME="$TMPDIR/home"
          mkdir -p "$HOME" "$TMPDIR/blood-cache" "$TMPDIR/blood-db" "$TMPDIR/blood-official"
          tar -xzf ${tetanusSrc} --strip-components=1 -C "$TMPDIR/blood-official"
          (
            cd "$TMPDIR/blood-official"
            git init -q
            git config user.name nix
            git config user.email nix@localhost
            git add -A
            GIT_AUTHOR_DATE="2027-01-01T00:00:00Z" GIT_COMMITTER_DATE="2027-01-01T00:00:00Z" \
              git commit -qm "tetanus v2027.1.1"
            git tag v2027.1.1
          )
          export BLOOD_TOOLCHAIN=local
          export BLOOD_STD_STORE="${tetanusToolchain}/share/blood/std-store"
          export BLOOD_PKG_OFFICIAL_REPO="file://$TMPDIR/blood-official"
          export BLOOD_PKG_CACHE="$TMPDIR/blood-cache"
          export BLOOD_DB="$TMPDIR/blood-db"
          export BLOOD_CC="${bloodCc}/bin/blood-cc"
          export BLOOD_PKG_ALLOW_LOCAL=1
          export WAYLAND_XML="${pkgs.wayland-scanner}/share/wayland/wayland.xml"
          export WAYLAND_PROTOCOLS_DIR="${pkgs.wayland-protocols}/share/wayland-protocols"
          export XKB_CONFIG_ROOT="${pkgs.xkeyboard_config}/share/X11/xkb"
        '';

        # Tetanus-native Artery build (native Blood backend, all seven binaries).
        arteryBinTetanus = pkgs.stdenv.mkDerivation {
          pname = "artery-bin-tetanus";
          version = workspaceVersion;
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./workspace.blood
              ./pkg
              ./apps
              ./data/fallback.html
            ];
          };
          nativeBuildInputs = [
            tetanusToolchain
            pkgs.git
            pkgs.pkg-config
            pkgs.python3
            pkgs.wayland-scanner
            pkgs.llvmPackages.clang
            pkgs.llvmPackages.compiler-rt
            pkgs.llvmPackages.lld
            bloodCc
          ];
          buildInputs = arteryCLibs;

          dontConfigure = true;

          buildPhase = ''
            runHook preBuild
            ${stripBloodBatches}
            ${tetanusArteryEnv}
            mkdir -p out-bin
            rm -f package.lock
            blood pkg lock
            blood build --offline artery.main -o out-bin/artery
            blood build --offline artery.shell.gtk.main -o out-bin/artery-shell-gtk
            blood build --offline artery.shell.chromium.main -o out-bin/artery-shell-chromium
            blood build --offline artery.shell.cef.main -o out-bin/artery-shell-cef
            blood build --offline artery.shell.servoshell.main -o out-bin/artery-shell-servoshell
            blood build --offline artery.test_helpers.main -o out-bin/artery-test-helpers
            blood build --offline artery.mcp.main -o out-bin/artery-mcp
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            mkdir -p $out/bin $out/share
            for b in out-bin/*; do
              install -m755 "$b" "$out/bin/$(basename "$b")"
            done
            ln -sf artery "$out/bin/viewport"
            for s in gtk chromium cef servoshell; do
              ln -sf "artery-shell-$s" "$out/bin/viewport-shell-$s"
            done
            for h in portal-frontend tray-item mpris-player inhibit-holder notification-sender; do
              cat > "$out/bin/$h" <<EOF
#!${pkgs.runtimeShell}
exec "\$(dirname \"\$0\")/artery-test-helpers" --helper "$h" "\$@"
EOF
              chmod 755 "$out/bin/$h"
            done
            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Artery — zero-Rust Blood Wayland compositor, Tetanus-native Blood backend";
            platforms = platforms.linux;
            mainProgram = "artery";
          };
        };

        # Tetanus Rust-backend Artery build. artery.main is emitted as Rust and
        # compiled with rustc -F unsafe-code; helper binaries are reused from
        # the Tetanus-native build.
        arteryBinRust = pkgs.stdenv.mkDerivation {
          pname = "artery-bin-rust";
          version = workspaceVersion;
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./workspace.blood
              ./pkg
              ./apps
              ./data/fallback.html
            ];
          };
          nativeBuildInputs = [
            tetanusToolchain
            pkgs.rustc
            pkgs.git
            pkgs.pkg-config
            pkgs.binutils
            pkgs.python3
            pkgs.wayland-scanner
            pkgs.llvmPackages.clang
            pkgs.llvmPackages.compiler-rt
            pkgs.llvmPackages.lld
          ];
          buildInputs = arteryCLibs;

          dontConfigure = true;

          buildPhase = ''
            runHook preBuild
            ${stripBloodBatches}
            ${tetanusArteryEnv}
            # Match the verified Rust-emission environment (Clang, not the
            # native bloodCc link wrapper).
            export BLOOD_CC="${pkgs.llvmPackages.clang}/bin/clang"

            mkdir -p "$TMPDIR/rust-out"
            rm -f package.lock
            blood pkg lock
            blood build --dev --offline --emit=rust artery.main -o "$TMPDIR/rust-out/artery.rs"
            grep -q '^#!\[forbid(unsafe_code)\]$' "$TMPDIR/rust-out/artery.rs" || {
              echo "artery-rust: generated Rust does not start with #![forbid(unsafe_code)]" >&2
              exit 1
            }

            # Trusted host crate generated from Tetanus tools/gen-rust-host.blood.
            ( cd "$TMPDIR/blood-official" && blood run --offline tools/gen-rust-host.blood ) > "$TMPDIR/rust-out/host.rs"
            test -s "$TMPDIR/rust-out/host.rs"

            # Audited native Vein/Artery bridge (pinned C shims in Tetanus).
            bash "$TMPDIR/blood-official/tools/libvein_native/build.sh" "$TMPDIR/rust-out/native"
            test -s "$TMPDIR/rust-out/native/libvein_native.a"
            test -s "$TMPDIR/rust-out/native/link-flags.txt"

            link_flags="$(cat "$TMPDIR/rust-out/native/link-flags.txt")"
            rustc --edition 2021 --crate-name blood_rust_host --crate-type rlib \
              -L native="$TMPDIR/rust-out/native" $link_flags \
              "$TMPDIR/rust-out/host.rs" \
              -o "$TMPDIR/rust-out/libblood_rust_host.rlib"

            RUSTC_BOOTSTRAP=1 rustc \
              -Z threads=16 -Z time-passes -C codegen-units=64 \
              -F unsafe-code --edition 2021 -A warnings \
              "$TMPDIR/rust-out/artery.rs" \
              --extern blood_rust_host="$TMPDIR/rust-out/libblood_rust_host.rlib" \
              -L native="$TMPDIR/rust-out/native" $link_flags \
              -o "$TMPDIR/rust-out/artery"
            test -x "$TMPDIR/rust-out/artery"
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            mkdir -p $out/bin $out/share
            # Reuse every Tetanus-native helper binary from arteryBinTetanus,
            # but never its native artery binary.
            for f in ${arteryBinTetanus}/bin/*; do
              name="$(basename "$f")"
              case "$name" in
                artery|viewport) continue ;;
              esac
              cp -a "$f" "$out/bin/$name"
            done
            install -m755 "$TMPDIR/rust-out/artery" "$out/bin/artery"
            ln -sf artery "$out/bin/viewport"
            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Artery — zero-Rust Blood Wayland compositor, Tetanus Rust backend";
            platforms = platforms.linux;
            mainProgram = "artery";
          };
        };

        # Pure sandboxed Artery Blood build derivation (zero internet, zero host HOME).
        arteryBin = pkgs.stdenv.mkDerivation {
          pname = "artery-bin";
          version = workspaceVersion;
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./workspace.blood
              ./pkg
              ./apps
              ./data/fallback.html
            ];
          };
          nativeBuildInputs = [
            bloodToolchain
            pkgs.git
            pkgs.pkg-config
            pkgs.wayland-scanner
            pkgs.llvmPackages.clang
            pkgs.llvmPackages.compiler-rt
            pkgs.llvmPackages.lld
            bloodCc
          ];
          buildInputs = arteryCLibs;

          dontConfigure = true;

          buildPhase = ''
            runHook preBuild
            export HOME="$TMPDIR/home"
            mkdir -p "$HOME" "$TMPDIR/blood-cache" "$TMPDIR/blood-db" "$TMPDIR/blood-official" out-bin
            # Blood v0.0.26 predates the Grant source field used by Tetanus;
            # keep the baseline build on the historical v0.0.26 grant shape.
            sed -i 's/ source: \.Blood,//' workspace.blood
            tar -xzf ${bloodOfficialSrc} --strip-components=1 -C "$TMPDIR/blood-official"
            (
              cd "$TMPDIR/blood-official"
              git init -q
              git config user.name nix
              git config user.email nix@localhost
              git add -A
              git commit -qm v0.0.26
              git tag v0.0.26
            )
            export BLOOD_TOOLCHAIN=local
            export BLOOD_STD_STORE="${bloodToolchain}/std-store"
            export BLOOD_PKG_OFFICIAL_REPO="$TMPDIR/blood-official"
            export BLOOD_PKG_CACHE="$TMPDIR/blood-cache"
            export BLOOD_DB="$TMPDIR/blood-db"
            export BLOOD_CC="${bloodCc}/bin/blood-cc"
            export BLOOD_PKG_ALLOW_LOCAL=1
            export WAYLAND_XML="${pkgs.wayland-scanner}/share/wayland/wayland.xml"
            export WAYLAND_PROTOCOLS_DIR="${pkgs.wayland-protocols}/share/wayland-protocols"
            export XKB_CONFIG_ROOT="${pkgs.xkeyboard_config}/share/X11/xkb"

            rm -f package.lock
            blood pkg lock
            blood build artery.main -o out-bin/artery
            blood build artery.shell.gtk.main -o out-bin/artery-shell-gtk
            blood build artery.shell.chromium.main -o out-bin/artery-shell-chromium
            blood build artery.shell.cef.main -o out-bin/artery-shell-cef
            blood build artery.shell.servoshell.main -o out-bin/artery-shell-servoshell
            blood build artery.test_helpers.main -o out-bin/artery-test-helpers
            blood build artery.mcp.main -o out-bin/artery-mcp
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            mkdir -p $out/bin $out/share
            for b in out-bin/*; do
              install -m755 "$b" "$out/bin/$(basename "$b")"
            done
            ln -sf artery "$out/bin/viewport"
            for s in gtk chromium cef servoshell; do
              ln -sf "artery-shell-$s" "$out/bin/viewport-shell-$s"
            done
            for h in portal-frontend tray-item mpris-player inhibit-holder notification-sender; do
              cat > "$out/bin/$h" <<EOF
#!${pkgs.runtimeShell}
exec "\$(dirname "\$0")/artery-test-helpers" --helper "$h" "\$@"
EOF
              chmod 755 "$out/bin/$h"
            done
            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Artery — zero-Rust Blood Wayland compositor";
            platforms = platforms.linux;
            mainProgram = "artery";
          };
        };

        mkArtery = pkgs.lib.makeOverridable ({
          shellBackend,
          chromiumBin ? null,
          binaries ? arteryBin,
          packageName ? "artery-${shellBackend}",
          installHelpers ? false,
        }:
          pkgs.stdenvNoCC.mkDerivation {
            pname = packageName;
            version = workspaceVersion;

            dontUnpack = true;
            dontConfigure = true;
            dontBuild = true;

            nativeBuildInputs = [ pkgs.makeWrapper ]
              ++ pkgs.lib.optionals (shellBackend == "webkitgtk") [ pkgs.wrapGAppsHook4 ];

            buildInputs = pkgs.lib.optionals (shellBackend == "webkitgtk") (with pkgs; [
              gtk4
              webkitgtk_6_0
              shared-mime-info
              gsettings-desktop-schemas
            ]);

            dontWrapGApps = true;

            installPhase = ''
              runHook preInstall

              mkdir -p $out/bin $out/share
              cp ${binaries}/bin/artery $out/bin/artery
              ln -sf artery $out/bin/viewport
              cp ${binaries}/bin/artery-mcp $out/bin/artery-mcp
              ln -sf artery-mcp $out/bin/viewport-mcp
            '' + pkgs.lib.optionalString installHelpers ''
              # Expose the remaining helper binaries from the same toolchain build.
              for f in ${binaries}/bin/*; do
                name="$(basename "$f")"
                case "$name" in
                  artery|viewport|artery-mcp|viewport-mcp) continue ;;
                esac
                cp -a "$f" "$out/bin/$name"
              done
            '' + ''

              mkdir -p $out/share/viewport
              cp -r ${viewportAssets}/data/shell $out/share/viewport/shell

              mkdir -p $out/share/xdg-desktop-portal/portals
              cp ${viewportAssets}/data/portal-share/xdg-desktop-portal/portals/viewport.portal \
                $out/share/xdg-desktop-portal/portals/viewport.portal
              mkdir -p $out/lib/systemd/user
              cp ${viewportAssets}/data/systemd/user/viewport-session.target \
                $out/lib/systemd/user/viewport-session.target

              cp ${viewportAssets}/data/fallback.html $out/share/viewport/fallback.html
              cp ${viewportAssets}/data/config.example.json $out/share/viewport/config.example.json
              mkdir -p $out/share/man/man1
              cp ${viewportAssets}/docs/viewport.1 $out/share/man/man1/viewport.1
              # Keep viewport.1 for compatibility and expose the artery.1 alias.
              ln -s viewport.1 $out/share/man/man1/artery.1

              wrapProgram $out/bin/artery \
                --set VIEWPORT_SHELL_BACKEND ${pkgs.lib.escapeShellArg shellBackend} \
                --set-default XKB_CONFIG_ROOT ${pkgs.xkeyboard_config}/share/X11/xkb \
                --prefix LD_LIBRARY_PATH : ${runtimeLibraryPath}
            '' + pkgs.lib.optionalString (shellBackend == "webkitgtk") ''
              makeWrapper ${binaries}/bin/artery-shell-gtk \
                $out/bin/artery-shell-gtk "''${gappsWrapperArgs[@]}"
              ln -sf artery-shell-gtk $out/bin/viewport-shell-gtk
            '' + pkgs.lib.optionalString (shellBackend == "cef") ''
              mkdir -p $out/lib/viewport-cef
              for entry in ${cefDistribution}/*; do
                case "$(basename "$entry")" in
                  include|libcef_dll|cmake|CMakeLists.txt|CREDITS.html|archive.json) ;;
                  *) ln -s "$entry" $out/lib/viewport-cef/ ;;
                esac
              done
              makeWrapper ${binaries}/bin/artery-shell-cef \
                $out/bin/artery-shell-cef \
                --prefix LD_LIBRARY_PATH : $out/lib/viewport-cef
              ln -sf artery-shell-cef $out/bin/viewport-shell-cef
            '' + pkgs.lib.optionalString (shellBackend == "chromium") ''
              makeWrapper ${binaries}/bin/artery-shell-chromium \
                $out/bin/artery-shell-chromium \
                --set-default VIEWPORT_CHROMIUM_BIN ${
                  if chromiumBin != null
                  then pkgs.lib.escapeShellArg chromiumBin
                  else "${pkgs.chromium}/bin/chromium"
                }
              ln -sf artery-shell-chromium $out/bin/viewport-shell-chromium
            '' + pkgs.lib.optionalString (shellBackend == "servoshell") ''
              makeWrapper ${binaries}/bin/artery-shell-servoshell \
                $out/bin/artery-shell-servoshell \
                --set-default VIEWPORT_SERVOSHELL_BIN ${pkgs.servo}/bin/servoshell
              ln -sf artery-shell-servoshell $out/bin/viewport-shell-servoshell
            '' + ''
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Artery (Blood Wayland compositor), shell on ${shellBackend}";
              platforms = platforms.linux;
              mainProgram = "artery";
            };
          });

        wpe = mkArtery { shellBackend = "wpe"; };
        webkitgtk = mkArtery { shellBackend = "webkitgtk"; };
        chromium = mkArtery { shellBackend = "chromium"; };
        cef = mkArtery { shellBackend = "cef"; };
        servoshell = mkArtery { shellBackend = "servoshell"; };
        arteryTetanus = mkArtery {
          shellBackend = "wpe";
          binaries = arteryBinTetanus;
          packageName = "artery-tetanus";
          installHelpers = true;
        };
        arteryRust = mkArtery {
          shellBackend = "wpe";
          binaries = arteryBinRust;
          packageName = "artery-rust";
          installHelpers = true;
        };

        workstationShell = { engine }: pkgs.mkShell {
          packages = testTools
            ++ arteryCLibs
            ++ pkgs.lib.optionals engine [ wpewebkit ];

          CEF_PATH = cefDistribution;

          shellHook = ''
            export PATH="$HOME/.blood/bin:$PATH"
            export BLOOD_CC="${bloodCc}/bin/blood-cc"
            # bloodCc compiles C shims with -DARTERY_RELEASE; mirror that in the
            # environment so release-gate tests see the active build mode.
            export ARTERY_RELEASE=1
            export BLOOD_PKG_ALLOW_LOCAL=1
            export WAYLAND_XML="${pkgs.wayland-scanner}/share/wayland/wayland.xml"
            export WAYLAND_PROTOCOLS_DIR="${pkgs.wayland-protocols}/share/wayland-protocols"
            export XKB_CONFIG_ROOT="${pkgs.xkeyboard_config}/share/X11/xkb"
            export LD_LIBRARY_PATH="${runtimeLibraryPath}:/run/opengl-driver/lib''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

            if [ ! -d /run/opengl-driver/share/glvnd/egl_vendor.d ] \
               && [ ! -d /usr/share/glvnd/egl_vendor.d ]; then
              export __EGL_VENDOR_LIBRARY_DIRS=${pkgs.mesa}/share/glvnd/egl_vendor.d
            fi

            echo "artery devshell (zero-Rust Blood)"
            echo "  blood       : $(blood --version 2>/dev/null || echo 'MISSING (install to ~/.blood/bin)')"
            echo "  wpe-webkit  : $(pkg-config --modversion wpe-webkit-2.0 2>/dev/null || echo 'MISSING (nix develop .#wpe)')"
            echo "  gtk4        : $(pkg-config --modversion gtk4 2>/dev/null || echo MISSING)"
            echo "  webkitgtk   : $(pkg-config --modversion webkitgtk-6.0 2>/dev/null || echo MISSING)"
            echo
            echo "  blood check --all-errors && blood lint && blood test"
          '';
        };

        # Pure, non-compositor checks. Each runs against a read-only copy of
        # the flake source in the Nix sandbox: no network, no /dev/dri, no
        # host runtime directories. Scripts that follow the repository's
        # automake-style convention exit 77 when a prerequisite (for example
        # /run/user or /run/udev) is unavailable in the sandbox; that is
        # reported as a skip rather than a failure.
        mkCheck = name: command:
          pkgs.runCommand "artery-check-${name}" {
            src = self;
            nativeBuildInputs = with pkgs; [
              bash
              coreutils
              findutils
              gnugrep
              gnused
              util-linux
              python3
              nodejs
            ];
          } ''
            set -e
            export HOME="$TMPDIR/home"
            export XDG_RUNTIME_DIR="$TMPDIR/xdg-runtime"
            export npm_config_cache="$TMPDIR/npm-cache"
            export npm_config_update_notifier=false
            export npm_config_audit=false
            export npm_config_fund=false
            mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
            chmod 700 "$XDG_RUNTIME_DIR"
            cp -a "$src" source
            chmod -R u+w source
            patchShebangs source
            cd source

            echo "=== check ${name}"
            set +e
            ${command}
            status=$?
            set -e
            if [ "$status" -eq 77 ]; then
              echo "=== check ${name}: skipped (exit 77: prerequisite unavailable in pure sandbox)"
            elif [ "$status" -ne 0 ]; then
              echo "=== check ${name}: FAILED (exit $status)" >&2
              exit "$status"
            else
              echo "=== check ${name}: passed"
            fi
            touch "$out"
          '';
      in
      {
        checks = {
          zero-rust-policy = mkCheck "zero-rust-policy"
            "bash tests/zero-rust-policy.test.sh";
          integration-runner = mkCheck "integration-runner"
            "bash tests/integration-runner.test.sh";
          bench-shell-parse = mkCheck "bench-shell-parse"
            "bash tests/bench-shell-parse.test.sh";
          stall-watch = mkCheck "stall-watch"
            "bash tests/stall-watch.test.sh";
          virtual-monitors = mkCheck "virtual-monitors"
            "bash tests/virtual-monitors.test.sh";
          vendor-shell-deps = mkCheck "vendor-shell-deps"
            "bash scripts/vendor-shell-deps.sh --check";
          npm-test = mkCheck "npm-test" "npm test";
        };

        packages = {
          inherit wpe webkitgtk chromium cef servoshell wpewebkit;
          artery = arteryBin;
          artery-tetanus = arteryTetanus;
          artery-rust = arteryRust;
          artery-tetanus-bin = arteryBinTetanus;
          artery-rust-bin = arteryBinRust;
          tetanus-toolchain = tetanusToolchain;
          default = chromium;
        } // pkgs.lib.optionalAttrs (system == "x86_64-linux") {
          vm = self.nixosConfigurations.vm.config.system.build.vm;
          vdi = import "${nixpkgs}/nixos/lib/make-disk-image.nix" {
            inherit pkgs;
            inherit (pkgs) lib;
            config = self.nixosConfigurations.vdi.config;
            name = "artery-vdi";
            diskSize = 24576;
            format = "raw";
            partitionTableType = "legacy";
            label = "nixos";
            postVM = ''
              export HOME=$PWD
              export PATH=${pkgs.virtualbox}/bin:$PATH
              echo "converting to VDI..."
              VBoxManage convertfromraw "$diskImage" artery.vdi --format VDI
              rm -f "$diskImage"
              mv artery.vdi $out/artery.vdi
            '';
          };
        };

        devShells.default = workstationShell { engine = false; };
        devShells.wpe = workstationShell { engine = true; };
      }) // {
      nixosConfigurations.vm = nixpkgs.lib.nixosSystem {
        system = "x86_64-linux";
        modules = [
          self.nixosModules.default
          ./nix/vm.nix
        ];
      };

      nixosConfigurations.vdi = nixpkgs.lib.nixosSystem {
        system = "x86_64-linux";
        modules = [
          self.nixosModules.default
          ./nix/vdi.nix
        ];
      };

      nixosModules.portal = { config, lib, pkgs, ... }:
        let
          cfg = config.programs.artery;
        in
        {
          options.programs.artery.package = lib.mkOption {
            type = lib.types.package;
            default = self.packages.${pkgs.stdenv.hostPlatform.system}.chromium;
            defaultText = lib.literalExpression "artery.packages.\${system}.chromium";
            description = "The Artery package this system runs.";
          };

          options.programs.artery.portals.enable =
            lib.mkEnableOption "xdg-desktop-portal wiring for Artery";

          config = lib.mkIf config.programs.artery.portals.enable {
            xdg.portal = {
              enable = true;
              wlr.enable = lib.mkDefault true;
              extraPortals = [
                pkgs.xdg-desktop-portal-gtk
                (cfg.package or self.packages.${pkgs.stdenv.hostPlatform.system}.chromium)
              ];
              # Legacy `viewport` portal-config name is kept for compatibility
              # and mirrors data/portal-config/xdg-desktop-portal/viewport-portals.conf.
              config.viewport = {
                default = [ "gtk" "*" ];
                "org.freedesktop.impl.portal.Settings" = [ "viewport" "gtk" ];
                "org.freedesktop.impl.portal.ScreenCast" = [ "viewport" "wlr" ];
                "org.freedesktop.impl.portal.RemoteDesktop" = [ "viewport" "wlr" ];
                "org.freedesktop.impl.portal.Clipboard" = [ "viewport" ];
                "org.freedesktop.impl.portal.InputCapture" = [ "viewport" ];
                "org.freedesktop.impl.portal.Screenshot" = [ "viewport" "wlr" ];
                "org.freedesktop.impl.portal.Inhibit" = [ "viewport" "gtk" ];
                "org.freedesktop.impl.portal.GlobalShortcuts" = [ "viewport" "gnome" ];
              };
            };
          };
        };

      nixosModules.default = { config, lib, pkgs, ... }:
        let
          cfg = config.programs.artery;
          inherit (lib) mkDefault mkEnableOption mkOption mkIf types;

          configFile = pkgs.writeText "artery-config.json" (builtins.toJSON
            ({
              timeout_ms = cfg.timeoutMs;
              shell_backend = cfg.shellBackend;
            }
            // lib.optionalAttrs (cfg.url != null) { inherit (cfg) url; }
            // lib.optionalAttrs cfg.urlSpan { url_span = true; }
            // lib.optionalAttrs (cfg.terminal != null) { inherit (cfg) terminal; }
            // lib.optionalAttrs (cfg.menu != null) { inherit (cfg) menu; }
            // lib.optionalAttrs (cfg.binds != { }) { inherit (cfg) binds; }
            // lib.optionalAttrs (cfg.bindsOverride != { })
              { binds_override = cfg.bindsOverride; }
            // lib.optionalAttrs (cfg.startup != null) { inherit (cfg) startup; }
            // lib.optionalAttrs (!cfg.vtSwitching) { vt_switching = false; }
            // cfg.settings));
        in
        {
          imports = [ self.nixosModules.portal ];

          options.programs.artery = {
            enable = mkEnableOption "the Artery Wayland compositor";
            configFile = mkOption {
              type = types.path;
              internal = true;
              default = configFile;
              description = "Path to the generated bootstrap config.";
            };
            shellBackend = mkOption {
              type = types.enum [ "cef" "webkitgtk" "chromium" "wpe" "servoshell" ];
              default = "chromium";
              description = "Which web engine renders the desktop shell.";
            };
            chromiumBinary = mkOption {
              type = types.nullOr types.str;
              default = null;
              description = "Browser executable for the chromium shell backend.";
            };
            userConfig = mkOption {
              type = types.bool;
              default = false;
              description = "Leave the bootstrap config to the user (~/.config/artery/config.json, falling back to ~/.config/viewport/config.json).";
            };
            url = mkOption {
              type = types.nullOr types.str;
              default = null;
              description = "Web endpoint the shell UI is loaded from.";
            };
            urlSpan = mkOption {
              type = types.bool;
              default = false;
              description = "Whether url spans every monitor.";
            };
            timeoutMs = mkOption {
              type = types.int;
              default = 5000;
              description = "Milliseconds to wait for the shell's first painted frame.";
            };
            terminal = mkOption {
              type = types.nullOr types.str;
              default = null;
              description = "Command bound to Mod4+Return.";
            };
            menu = mkOption {
              type = types.nullOr types.str;
              default = null;
              description = "Command bound to Mod4+d.";
            };
            bindsOverride = mkOption {
              type = types.attrsOf (types.nullOr types.str);
              default = { };
              description = "Keybindings overriding built-in defaults.";
            };
            startup = mkOption {
              type = types.nullOr types.str;
              default = null;
              description = "Command run once after the compositor is up.";
            };
            vtSwitching = mkOption {
              type = types.bool;
              default = true;
              description = "Whether Ctrl+Alt+F1..F12 may switch VTs.";
            };
            binds = mkOption {
              type = types.attrsOf types.str;
              default = { };
              description = "Full keymap replacement.";
            };
            settings = mkOption {
              type = types.attrs;
              default = { };
              description = "Extra keys merged into config.json verbatim.";
            };
          };

          config = mkIf cfg.enable {
            programs.artery.package =
              mkDefault (self.packages.${pkgs.stdenv.hostPlatform.system}.${cfg.shellBackend}.override {
                chromiumBin = cfg.chromiumBinary;
              });
            environment.systemPackages = [ cfg.package pkgs.gdb ];
            # Legacy `viewport-session` target name is kept for compatibility.
            systemd.user.targets.viewport-session = {
              description = "Artery compositor session";
              bindsTo = [ "graphical-session.target" ];
              wants = [ "graphical-session-pre.target" ];
              after = [ "graphical-session-pre.target" ];
            };
            services.seatd.enable = true;
            security.polkit.enable = true;
            hardware.graphics.enable = true;
            systemd.services."artery-stall-capture@" = {
              description = "Capture backtraces from a stalled Artery event loop (%i)";
              serviceConfig = {
                Type = "simple";
                User = "%i";
                ExecStart = "${pkgs.python3}/bin/python3 ${./scripts/stall-watch.py} --inside-unit";
                AmbientCapabilities = [ "CAP_SYS_PTRACE" ];
                CapabilityBoundingSet = [ "CAP_SYS_PTRACE" ];
                NoNewPrivileges = true;
                ProtectSystem = "strict";
                ProtectHome = "read-only";
                PrivateTmp = true;
                RestrictSUIDSGID = true;
                StateDirectory = "artery-stall-capture/%i";
                StateDirectoryMode = "0700";
                Environment = [ "PATH=/run/current-system/sw/bin" ];
              };
            };
            # Legacy `viewport` PAM service is kept for compatibility alongside `artery`.
            security.pam.services.viewport = { };
            security.pam.services.artery = { };
            services.gnome.at-spi2-core.enable = lib.mkDefault true;
            programs.artery.portals.enable = lib.mkDefault true;
            services.displayManager.sessionPackages = [
              (pkgs.writeTextFile {
                name = "artery-session";
                destination = "/share/wayland-sessions/artery.desktop";
                text = ''
                  [Desktop Entry]
                  Name=Artery
                  Comment=Zero-Rust Blood Wayland compositor with a ${
                    {
                      cef = "CEF";
                      webkitgtk = "WebKitGTK";
                      chromium = "Chromium";
                      wpe = "WPE WebKit";
                      servoshell = "Servo";
                    }.${cfg.shellBackend}
                  } shell
                  Exec=${cfg.package}/bin/artery${lib.optionalString (!cfg.userConfig) " --config ${configFile}"}
                  Type=Application
                '';
                passthru.providedSessions = [ "artery" ];
              })
            ];
          };
        };
    };
}
