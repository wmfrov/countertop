---
name: Compile-checking Pake patches on Linux
description: How to cargo-check the patched Pake Tauri template in this workspace, and template quirks.
---

The patched Pake template can be compile-checked on Linux (not macOS-only code):
nix-shell with `-I nixpkgs=flake:nixpkgs -p rustup gcc pkg-config webkitgtk_4_1 gtk3 libsoup_3 openssl glib cairo pango gdk-pixbuf atk librsvg`, then rustup stable (nix rustc is too old for Pake's lockfile). Create a dummy `../dist/index.html` or `generate_context!` panics. Use `cargo check`, not `cargo test`: linking fills the 5 GB /tmp.

Published Pake templates (3.17.1, 3.21.0) already contain a non-macOS `.decorations(false)`, so guards must not reject that string.

**Why:** Native behavior still needs the user's Mac, but compile errors can be caught here.
**How to apply:** Before handing over Rust changes to the desktop build, patch a fresh template from the npm tarball and run cargo check.
