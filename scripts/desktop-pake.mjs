import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile, access } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

// Pake constructs its webview directly rather than from Tauri's window config.
// Fail closed when that upstream construction changes.
export function patchWindowBuilder(source) {
  // Pake itself only sets `.decorations(false)` on Windows/Linux (behind
  // --hide-window-decorations), so that call alone is not a conflict.
  if (source.includes("accept_first_mouse")) {
    throw new Error("Pake already configures first-mouse input; review upstream behavior before building.");
  }
  const builder = /let mut window_builder = WebviewWindowBuilder::new\([^;]+;/g;
  const matches = [...source.matchAll(builder)];
  if (matches.length !== 1) {
    throw new Error("Unsupported Pake window builder. Expected exactly one mutable WebviewWindowBuilder initialization.");
  }
  return source.replace(builder, (match) => `${match}

    // Countertop: deliver the activating click to the webview on macOS, and
    // drop the native title bar (the web app handles window dragging).
    #[cfg(target_os = "macos")]
    {
        window_builder = window_builder.accept_first_mouse(true).decorations(false);
    }`);
}

// Pake's window-state plugin restores the saved "decorated" flag, which would
// bring the title bar back for anyone who ran an older build. Stop restoring it.
export function skipDecorationRestore(source) {
  const flags = "StateFlags::all() & !StateFlags::VISIBLE & !StateFlags::FULLSCREEN";
  if (source.split(flags).length !== 2 || source.includes("!StateFlags::DECORATIONS")) {
    throw new Error("Unsupported Pake window-state flags. Expected exactly one restore flag set.");
  }
  return source.replace(flags, `${flags} & !StateFlags::DECORATIONS`);
}

function replaceOnce(source, pattern, replace, what) {
  const matches = [...source.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"))];
  if (matches.length !== 1) {
    throw new Error(`Unsupported Pake lib.rs: expected exactly one ${what}, found ${matches.length}.`);
  }
  return source.replace(pattern, replace);
}

// Menu bar mode: register the Countertop module, its commands, and its setup.
export function addCountertopModule(source) {
  if (source.includes("countertop")) {
    throw new Error("Pake lib.rs already mentions countertop; refusing to patch twice.");
  }
  let out = replaceOnce(source, /^mod util;$/m, "mod util;\nmod countertop;", "`mod util;` declaration");
  out = replaceOnce(out, /(tauri::generate_handler!\[[^\]]*?\n([ \t]*)[A-Za-z_:]+,\n)([ \t]*\]\))/,
    (_m, head, indent, tail) => `${head}${indent}countertop::countertop_get_mode,\n${indent}countertop::countertop_set_mode,\n${indent}countertop::countertop_sync,\n${indent}countertop::countertop_settings_closed,\n${tail}`,
    "tauri::generate_handler![...] list");
  out = replaceOnce(out, /\n([ \t]*)set_global_shortcut\(\n[^;]*?\)\?;\n/,
    (match, indent) => `${match}${indent}// Countertop: menu bar mode (one status item per counter).\n${indent}countertop::setup(app, &startup_window_revealed)?;\n`,
    "set_global_shortcut(...)?; call in setup");
  return out;
}

// The web app listens for menu bar actions, which needs the event permissions.
export function addEventPermissions(json) {
  const capability = JSON.parse(json);
  if (capability.identifier !== "pake-capability" || !Array.isArray(capability.permissions) ||
      !capability.webviews?.includes("pake")) {
    throw new Error("Unsupported Pake capability file.");
  }
  for (const permission of ["core:event:allow-listen", "core:event:allow-unlisten"]) {
    if (!capability.permissions.includes(permission)) capability.permissions.push(permission);
  }
  return JSON.stringify(capability, null, 2) + "\n";
}

const countertopModule = new URL("./desktop/countertop.rs", import.meta.url);

async function main() {
  const [executable, ...args] = process.argv.slice(2);
  if (!executable) throw new Error("Usage: node scripts/desktop-pake.mjs /path/to/pake [Pake arguments]");
  const entry = await realpath(executable);
  const root = path.resolve(path.dirname(entry), "..");
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (manifest.name !== "pake-cli" || !/^3\./.test(manifest.version) ||
      entry !== path.join(root, "dist", "cli.js")) {
    throw new Error("Expected a Pake 3.x npm installation (dist/cli.js). Resolve any shell shim to the actual Pake executable.");
  }
  const windowPath = "src-tauri/src/app/window.rs";
  const libPath = "src-tauri/src/lib.rs";
  const patchedWindow = patchWindowBuilder(await readFile(path.join(root, windowPath), "utf8"));
  const capabilityPath = "src-tauri/capabilities/default.json";
  const patchedLib = addCountertopModule(skipDecorationRestore(await readFile(path.join(root, libPath), "utf8")));
  const patchedCapability = addEventPermissions(await readFile(path.join(root, capabilityPath), "utf8"));
  const moduleSource = await readFile(countertopModule, "utf8");
  const modules = path.join(root, "node_modules");
  await access(modules);
  const temp = await mkdtemp(path.join(tmpdir(), "countertop-pake-"));
  try {
    // Never modify global Pake or a generated Pake cache. Patch a fresh template
    // before its CLI creates the build workspace.
    await cp(root, temp, {
      recursive: true,
      filter: (file) => !path.relative(root, file).split(path.sep)
        .some((part) => ["node_modules", "target", ".pake", "gen"].includes(part)),
    });
    await symlink(modules, path.join(temp, "node_modules"), "dir");
    await writeFile(path.join(temp, windowPath), patchedWindow);
    await writeFile(path.join(temp, libPath), patchedLib);
    await writeFile(path.join(temp, capabilityPath), patchedCapability);
    await writeFile(path.join(temp, "src-tauri/src/countertop.rs"), moduleSource);
    console.log(`Pake ${manifest.version}: first-click input, frameless window, and menu bar mode added in isolated template.`);
    const child = spawn(process.execPath, [path.join(temp, "dist/cli.js"), ...args], {
      stdio: "inherit",
      env: {
        ...process.env,
        CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ||
          path.join(homedir(), "Library/Caches/Countertop/pake", manifest.version, "target"),
      },
    });
    const forward = (signal) => child.kill(signal);
    const interrupt = () => forward("SIGINT");
    const terminate = () => forward("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    try {
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (status) => resolve(status ?? 1));
      });
      process.exitCode = code;
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Desktop packaging failed: ${error.message}`);
    process.exitCode = 1;
  });
}