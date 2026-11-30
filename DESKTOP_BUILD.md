# Desktop build notes (Pake / Tauri)

Technical reference for building the **Countertop** macOS desktop app from the
`artifacts/tally-counters` web app. If you just want to build it, run
`./build-desktop.sh`. This file explains *why* each step exists so the process
can be maintained or debugged. macOS only.

## What the desktop app is

The frontend (`artifacts/tally-counters`, a static React 19 + Vite SPA, state in
`localStorage`) is the only source of truth. [Pake](https://github.com/tw93/Pake)
wraps the built `dist/` in a Tauri (Rust) shell and **embeds the assets into the
compiled binary** — so there are no loose HTML/JS files in the `.app`, and there
is no separate Rust source to maintain. Every content change requires a repackage
(fast after the first compile: crates are cached, so it's re-embed + relink).

The window is built with Pake's `--always-on-top`, so it floats above other
apps. Remove that flag from `build-desktop.sh` to get a normal window.

It is also frameless on macOS (no title bar or traffic lights) to keep it small:
`scripts/desktop-pake.mjs` adds `.decorations(false)` to the window builder and
stops Pake's window-state plugin from restoring the saved `decorated` flag.
Press-and-drag anywhere in the app moves the window (`useWindowDrag` in
`App.tsx`); a press without movement is still a normal click. Resize from the
window edges; quit with Cmd-Q.

## Prerequisites

- Node 18+ (`brew install node`)
- pnpm (`npm i -g pnpm`)
- Rust ≥ 1.85 (`brew install rust`, provides `cargo`)
- Pake (`npm i -g pake-cli`)
- Xcode Command Line Tools (`xcode-select --install`)

## The four non-obvious gotchas

Each of these individually produces a **blank/black window** or a build failure,
and each cost real debugging time. The build script handles all four.

1. **The workspace excludes macOS native binaries.** `pnpm-workspace.yaml`
   `overrides` set every `*-darwin-*` binary (rollup, esbuild, lightningcss,
   `@tailwindcss/oxide`) to `"-"` because the project is deployed on Replit
   (linux-x64). A plain `pnpm install` on a Mac therefore omits the binaries Vite
   needs. The script temporarily comments out the `darwin-<arch>` exclusions,
   installs, runs `pnpm rebuild esbuild`, then **restores** the file (backup +
   `trap`) so git stays clean. `node_modules` keeps the binaries, so subsequent
   runs skip reinstalling.

2. **Build with `BASE_PATH=/`, not `./`.** Tauri serves the frontend from its
   custom-protocol *root*, so absolute `/assets/…` is correct. Relative `./`
   also makes `import.meta.env.BASE_URL` become `"./"`, and `App.tsx` uses
   `<Router base={BASE_URL.replace(/\/$/,"")}>` → `"."`, an invalid router base
   → wouter matches nothing → blank screen.

3. **The router must match `/index.html`.** Pake loads the app via
   `WebviewUrl::App("index.html")`, so the runtime pathname is `/index.html`, not
   `/`. Without a matching route it falls through to wouter's catch-all
   ("Not Found"). `App.tsx` has an explicit `<Route path="/index.html" .../>`
   (additive; no effect on the web build). **Keep this route.**

4. **Strip `crossorigin` from the emitted `<script>`/`<link>`.** Vite emits
   `type="module" crossorigin`; Tauri's release WKWebView can reject the
   CORS-mode fetch over the custom protocol, leaving `#root` empty. The script
   removes it from the built `index.html` (harmless).

Also: Pake rejects pnpm > 10.x and falls back to `npm`; Homebrew's `npm`
launcher can lack its executable bit, which breaks the fallback — the script
`chmod +x`'s it.

## Verifying a build without launching the GUI

`screencapture` needs Screen Recording permission, so to confirm rendering
headlessly: serve `dist/public` and dump the post-JS DOM.

```bash
( cd artifacts/tally-counters/dist/public && python3 -m http.server 8848 & )
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --disable-gpu --dump-dom http://localhost:8848/index.html \
  | grep -c 'bg-background'      # >0 means React mounted the board
```

## Workflow

Edit the frontend (in Replit or locally) → push/pull so `main` has the change →
`./build-desktop.sh` → install the new `Countertop.dmg`. Never hand-edit the
generated Tauri/Rust project under Pake's cache; it is regenerated every build.

## First click on an inactive window

Build through `./build-desktop.sh`, not a bare `pake` command. The script uses
`scripts/desktop-pake.mjs` to copy the installed Pake 3.x template into a temporary
directory and enable Tauri's macOS `accept_first_mouse(true)` on the native webview
builder. Pake builds its window directly, so a standalone `acceptFirstMouse`
JSON setting is not sufficient. No global installation or generated cache source
is patched, and the temporary copy is removed after packaging.

The helper logs the installed version and refuses unknown builder structures
instead of silently packaging without the fix. Its transformation was checked
against the published Pake 3.17.1 template; the Mac's installed version cannot be
detected from Replit. Keep your existing Pake version when supported rather than
upgrading blindly. Dependencies must be present in that installation's
`node_modules`. Rust outputs are reused in
`~/Library/Caches/Countertop/pake/<version>/target` (or your `CARGO_TARGET_DIR`).

After pulling the changes on your Mac:

1. Quit Countertop, run `./build-desktop.sh`, and replace the installed app using
   the resulting DMG. Keep the same app name and existing app data.
2. Leave part of a counter exposed behind your browser. With the browser active,
   click the counter once: it should activate and increment exactly once.
3. Repeat with two quick clicks and two slow clicks: each pair should add two.
   Switching with Cmd-Tab or clicking the title bar must not add anything.
4. Check decrement, reset, and settings. Click-through applies to the webview,
   **including these controls**, so reset can act on the first click too.
5. Quit and reopen to confirm your tallies and settings persist.

The app name, packaging arguments, frontend URL, and storage keys are unchanged.
There is no synthetic click, focus-triggered increment, or double-click timer.
The window still gains focus; clicks on another window covering the counter do
not reach it. Browser behavior is unchanged.

Validation in Linux covers the source transformation and shell syntax:
`node --test scripts/desktop-pake.test.mjs` and `bash -n build-desktop.sh`.
**Native compilation and activation-click behavior require macOS and have not
been verified in Replit.** A browser test cannot establish macOS first-mouse behavior.
