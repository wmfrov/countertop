import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile, access } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

// Pake constructs its webview directly rather than from Tauri's window config.
// Fail closed when that upstream construction changes.
export function patchWindowBuilder(source) {
  if (source.includes("accept_first_mouse") || source.includes(".decorations(")) {
    throw new Error("Pake already configures first-mouse input or decorations; review upstream behavior before building.");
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
  const patchedLib = skipDecorationRestore(await readFile(path.join(root, libPath), "utf8"));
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
    console.log(`Pake ${manifest.version}: macOS first-click input and frameless window enabled in isolated template.`);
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