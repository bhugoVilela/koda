// `npm run tauri …`: the Tauri CLI, and after a build, Koda.app signed so macOS
// knows the next build as the same app.
//
// Cargo's linker signs a binary ad hoc, and macOS then identifies the app by that
// build's hash: every update was a new app, and it asked again for Desktop,
// Documents, Photos… that the user had already answered. An ad hoc signature
// that names the bundle id as its requirement stays the same across builds, and
// needs no certificate or keychain. (Any app can claim that bundle id, so it's
// a weaker identity than a certificate's.)
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

/** Run a command on this terminal; end with its exit code if it fails. */
function run(command, commandArgs) {
  const done = spawnSync(command, commandArgs, { stdio: "inherit" });
  if (done.error) console.error(`Couldn't run ${command}: ${done.error.message}`);
  if (done.status !== 0) process.exit(done.status ?? 1);
}

run(join(root, "node_modules/.bin/tauri"), args);

if (args[0] === "build" && process.platform === "darwin") {
  const target = resolve(process.env.CARGO_TARGET_DIR || join(root, "src-tauri/target"));
  const profile = args.includes("--debug") || args.includes("-d") ? "debug" : "release";
  const bundles = join(target, profile, "bundle/macos");
  const apps = existsSync(bundles) ? readdirSync(bundles).filter((n) => n.endsWith(".app")) : [];
  for (const name of apps) {
    const app = join(bundles, name);
    const plist = join(app, "Contents/Info.plist");
    const read = spawnSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist], { encoding: "utf8" });
    const id = read.stdout?.trim();
    if (read.status !== 0 || !id) {
      console.error(`Couldn't read the bundle id of ${app}`);
      process.exit(1);
    }
    const requirement = `=designated => identifier "${id}"`;
    run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", id, "--requirements", requirement, app]);
    run("/usr/bin/codesign", ["--verify", "--strict", app]);
    console.log(`Signed ${name} as ${id}`);
  }
}
