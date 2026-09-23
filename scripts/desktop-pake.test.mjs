import { test } from "node:test";
import assert from "node:assert/strict";
import { enableFirstMouse } from "./desktop-pake.mjs";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const source = `let mut window_builder = WebviewWindowBuilder::new(app, label, url)
        .title(effective_title)
        .visible(visible)
        .maximized(window_config.maximize);
    window_builder = window_builder.inner_size(1200.0, 800.0);`;

test("enables first-mouse only on macOS, before further builder use", () => {
  const result = enableFirstMouse(source);
  assert.match(result, /#\[cfg\(target_os = "macos"\)\]\s*\{\s*window_builder = window_builder.accept_first_mouse\(true\);/);
  assert.equal(result.split("accept_first_mouse(true)").length, 2);
  assert.ok(result.indexOf("accept_first_mouse") < result.indexOf(".inner_size"));
  assert.ok(result.includes('.title(effective_title)'));
});

test("rejects changed, ambiguous, or already-configured templates", () => {
  for (const input of ["", source.replace("let mut", "let"), source + source, source + "\n// accept_first_mouse"]) {
    assert.throws(() => enableFirstMouse(input));
  }
});

test("packages from an isolated patched copy, preserves arguments and exit status", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pake-fixture-"));
  try {
    for (const dir of ["dist", "src-tauri/src/app", "node_modules"]) {
      await mkdir(path.join(root, dir), { recursive: true });
    }
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "pake-cli", version: "3.17.1", type: "module" }));
    const rust = path.join(root, "src-tauri/src/app/window.rs");
    await writeFile(rust, source);
    const cli = path.join(root, "dist/cli.js");
    await writeFile(cli, `
      import { readFileSync } from "node:fs";
      import assert from "node:assert/strict";
      assert.ok(readFileSync(new URL("../src-tauri/src/app/window.rs", import.meta.url), "utf8").includes("accept_first_mouse(true)"));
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