import { test } from "node:test";
import assert from "node:assert/strict";
import { patchWindowBuilder, skipDecorationRestore, addCountertopModule, addEventPermissions } from "./desktop-pake.mjs";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const source = `let mut window_builder = WebviewWindowBuilder::new(app, label, url)
        .title(effective_title)
        .visible(visible)
        .maximized(window_config.maximize);
    window_builder = window_builder.inner_size(1200.0, 800.0);`;

const libSource = `mod app;
mod util;

fn run_app() {
    builder.with_state_flags(if init_fullscreen {
            StateFlags::FULLSCREEN
        } else {
            StateFlags::all() & !StateFlags::VISIBLE & !StateFlags::FULLSCREEN
        });
    app_builder
        .invoke_handler(tauri::generate_handler![
            download_file,
            webview_navigate,
        ])
        .setup(move |app| {
            set_global_shortcut(
                app.app_handle(),
                activation_shortcut,
                startup_window_revealed.clone(),
            )?;

            Ok(())
        });
}`;

const capabilitySource = JSON.stringify({
  identifier: "pake-capability",
  webviews: ["pake"],
  permissions: ["core:path:default"],
});

test("enables first-mouse and frameless only on macOS, before further builder use", () => {
  const result = patchWindowBuilder(source);
  assert.match(result, /#\[cfg\(target_os = "macos"\)\]\s*\{\s*window_builder = window_builder.accept_first_mouse\(true\).decorations\(false\);/);
  assert.equal(result.split("accept_first_mouse(true)").length, 2);
  assert.ok(result.indexOf("accept_first_mouse") < result.indexOf(".inner_size"));
  assert.ok(result.includes('.title(effective_title)'));
});

test("rejects changed, ambiguous, or already-configured templates", () => {
  for (const input of ["", source.replace("let mut", "let"), source + source, source + "\n// accept_first_mouse"]) {
    assert.throws(() => patchWindowBuilder(input));
  }
});

test("stops restoring the saved decorations flag", () => {
  const result = skipDecorationRestore(libSource);
  assert.ok(result.includes("!StateFlags::FULLSCREEN & !StateFlags::DECORATIONS"));
  for (const input of ["", libSource + libSource, result]) {
    assert.throws(() => skipDecorationRestore(input));
  }
});

test("allows Pake's own non-macOS decorations call", () => {
  const input = source + "\n#[cfg(not(target_os = \"macos\"))]\nwindow_builder = window_builder.decorations(false);";
  assert.equal(patchWindowBuilder(input).split("accept_first_mouse(true)").length, 2);
});

test("registers the menu bar module, its commands, and its setup", () => {
  const result = addCountertopModule(libSource);
  assert.ok(result.includes("mod util;\nmod countertop;"));
  assert.match(result, /webview_navigate,\n\s+countertop::countertop_get_mode,\n\s+countertop::countertop_set_mode,\n\s+countertop::countertop_sync,\n\s+countertop::countertop_settings_closed,\n\s+\]\)/);
  assert.match(result, /\)\?;\n.*\n\s+countertop::setup\(app, &startup_window_revealed\)\?;\n\n\s+Ok\(\(\)\)/);
  for (const input of ["", result, libSource.replace("mod util;", ""), libSource.replace("set_global_shortcut(", "set_shortcut("),
    libSource.replace("tauri::generate_handler!", "handlers!"), libSource + "\nmod util;"]) {
    assert.throws(() => addCountertopModule(input));
  }
});

test("grants event listening to the main webview only once", () => {
  const once = JSON.parse(addEventPermissions(capabilitySource));
  assert.deepEqual(once.permissions, ["core:path:default", "core:event:allow-listen", "core:event:allow-unlisten"]);
  assert.deepEqual(JSON.parse(addEventPermissions(JSON.stringify(once))).permissions, once.permissions);
  assert.throws(() => addEventPermissions(JSON.stringify({ identifier: "other", webviews: ["pake"], permissions: [] })));
});

test("packages from an isolated patched copy, preserves arguments and exit status", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pake-fixture-"));
  try {
    for (const dir of ["dist", "src-tauri/src/app", "src-tauri/capabilities", "node_modules"]) {
      await mkdir(path.join(root, dir), { recursive: true });
    }
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "pake-cli", version: "3.17.1", type: "module" }));
    const rust = path.join(root, "src-tauri/src/app/window.rs");
    await writeFile(rust, source);
    await writeFile(path.join(root, "src-tauri/src/lib.rs"), libSource);
    await writeFile(path.join(root, "src-tauri/capabilities/default.json"), capabilitySource);
    const cli = path.join(root, "dist/cli.js");
    await writeFile(cli, `
      import { readFileSync } from "node:fs";
      import assert from "node:assert/strict";
      assert.ok(readFileSync(new URL("../src-tauri/src/app/window.rs", import.meta.url), "utf8").includes("accept_first_mouse(true)"));
      const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
      assert.ok(lib.includes("!StateFlags::DECORATIONS") && lib.includes("countertop::setup("));
      assert.ok(readFileSync(new URL("../src-tauri/src/countertop.rs", import.meta.url), "utf8").includes("fn countertop_sync"));
      assert.ok(readFileSync(new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8").includes("core:event:allow-listen"));
      assert.deepEqual(process.argv.slice(2), ["local file.html", "--name", "Countertop"]);
      console.log("COPY=" + new URL("..", import.meta.url).pathname);
      process.exitCode = Number(process.env.FIXTURE_EXIT || 0);
    `);
    const args = ["scripts/desktop-pake.mjs", cli, "local file.html", "--name", "Countertop"];
    const output = execFileSync(process.execPath, args, { encoding: "utf8" });
    const copy = output.match(/COPY=(.*)/)[1];
    await assert.rejects(readFile(path.join(copy, "package.json")), { code: "ENOENT" });
    assert.equal(await readFile(rust, "utf8"), source);
    assert.throws(() => execFileSync(process.execPath, args, {
      env: { ...process.env, FIXTURE_EXIT: "7" }, stdio: "pipe",
    }), (error) => error.status === 7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});