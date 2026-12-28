// `npm run app:dev`: Koda Dev, one per git worktree.
//
// In the clone itself: port 1420, data in ~/.koda-dev. In a worktree it's a
// Koda Dev of its own, which runs beside the others: its app id and port come
// from the worktree's path, and its data is in the worktree (.koda-dev,
// git-ignored), so it goes when the worktree is removed.
//
//   npm run app:dev -- --seed <plan id>…   first copy these plans from ~/.koda-dev
//
// Anything else after `--` goes to `tauri dev`.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEV_ID = "io.github.bhugovilela.koda.dev";
/** What Koda sets for the Claudes it starts: from one of them, Koda Dev would open the installed app's data. */
const FROM_KODA = ["KODA_DATA_DIR", "KODA_PLAN", "KODA_KNOWLEDGE", "KODA_ASSISTANT"];

/** The single-instance plugin's socket for an app id. */
const instanceSocket = (id) => `/tmp/${id.replace(/[.-]/g, "_")}_si.sock`;

/** A worktree's own Koda Dev: the same each time for the same path, so Rust isn't rebuilt for a new id or port. */
export function worktreeInstance(root, branch) {
  const hash = createHash("sha256").update(root).digest("hex");
  const id = `${DEV_ID}.w${hash.slice(0, 10)}`;
  return {
    id,
    // A product name can't have these.
    name: `Koda Dev (${(branch || basename(root)).replace(/[/\\:*?"<>|]+/g, "-")})`,
    port: 14200 + (parseInt(hash.slice(0, 8), 16) % 1000),
    data: join(root, ".koda-dev"),
    socket: instanceSocket(id),
  };
}

/** `--seed a b` and what's left for `tauri dev`. `seed` is null without the flag. */
export function parseArgs(args) {
  const at = args.indexOf("--seed");
  if (at < 0) return { seed: null, rest: args };
  let end = at + 1;
  while (end < args.length && !args[end].startsWith("-")) end++;
  return { seed: args.slice(at + 1, end), rest: [...args.slice(0, at), ...args.slice(end)] };
}

/** Copy a plan between data folders, without its conversations: those belong to the original's folder. */
export function seedPlan(from, to, id) {
  const source = join(from, "stories", id);
  const target = join(to, "stories", id);
  if (!/^[\w-]+$/.test(id) || !existsSync(source)) throw new Error(`No plan ${id} in ${from}`);
  if (existsSync(target)) return false;
  cpSync(source, target, { recursive: true, filter: (path) => path !== join(source, "status") });
  writeFileSync(join(target, "sessions.json"), "[]\n");
  return true;
}

/** The plans in a data folder, one per line, to choose from. */
function planList(data) {
  const dir = join(data, "stories");
  const ids = existsSync(dir) ? readdirSync(dir) : [];
  return ids
    .map((id) => {
      try {
        return `  ${id}  ${JSON.parse(readFileSync(join(dir, id, "story.json"), "utf8")).title ?? ""}`;
      } catch {
        return `  ${id}`;
      }
    })
    .join("\n");
}

const isFree = (port) =>
  new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen({ port, host: "localhost" }, () => server.close(() => done(true)));
  });

/** `first`, or the next port nothing listens on. */
export async function freePort(first) {
  for (let port = first; port < first + 100; port++) if (await isFree(port)) return port;
  throw new Error(`No free port from ${first}`);
}

/** The Unix sockets some process has open; null when lsof can't tell. (Connecting to ask would raise that app's window.) */
function openSockets() {
  const out = spawnSync("/usr/sbin/lsof", ["-U", "-n", "-P", "-Fn"], { encoding: "utf8", maxBuffer: 1 << 26 });
  if (!out.stdout) return null;
  return new Set(
    out.stdout
      .split("\n")
      .filter((line) => line.startsWith("n"))
      .map((line) => line.slice(1)),
  );
}

/**
 * Remove the sockets that worktrees' Koda Devs left outside their worktree
 * when they were killed (quitting removes them): the single-instance one, and
 * koda.sock when the worktree's path is too long for it (koda-plans' app.rs).
 */
function sweepSockets() {
  const open = openSockets();
  if (!open) return;
  const isOpen = (path) => open.has(path) || open.has(`/private${path}`);
  const sweep = (dir, ours) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (ours(name) && !isOpen(path)) rmSync(path, { force: true });
    }
  };
  const prefix = basename(instanceSocket(`${DEV_ID}.w`)).replace("_si.sock", "");
  sweep("/tmp", (name) => name.startsWith(prefix) && name.endsWith("_si.sock"));
  const long = join(homedir(), "Library/Caches/koda-sockets");
  sweep(long, (name) => name.endsWith(".sock"));
  try {
    rmdirSync(long);
  } catch {
    // Not there, or another Koda Dev's is in it.
  }
}

/** End a process group: ask first, and kill what's still there after `patience` ms. */
export async function endGroup(pid, patience = 3000) {
  const signal = (name) => {
    try {
      process.kill(-pid, name);
      return true;
    } catch (e) {
      // ESRCH: nothing left. macOS says EPERM when all that's left has ended but isn't reaped yet.
      if (e.code === "ESRCH" || e.code === "EPERM") return false;
      throw e;
    }
  };
  signal("SIGTERM");
  for (const end = Date.now() + patience; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    if (!signal(0)) return;
  }
  signal("SIGKILL");
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout?.trim() ?? "";
  const [gitDir, commonDir] = git("rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split("\n");
  const inWorktree = !!commonDir && gitDir !== commonDir;
  const { seed, rest } = parseArgs(process.argv.slice(2));

  const env = { ...process.env };
  for (const name of [...FROM_KODA, "KODA_DEV_PORT"]) delete env[name];
  const args = ["dev", "--config", "src-tauri/tauri.dev.conf.json"];

  if (inWorktree) {
    const own = worktreeInstance(root, git("branch", "--show-current"));
    if (openSockets()?.has(own.socket)) throw new Error(`This worktree's Koda Dev is already running: ${own.name}`);
    const main = join(homedir(), ".koda-dev");
    if (seed && !seed.length) throw new Error(`Which plans? --seed <id>…, from ${main}:\n${planList(main)}`);
    for (const id of seed ?? []) {
      console.log(seedPlan(main, own.data, id) ? `Copied plan ${id}` : `Plan ${id} is already here: left as it is`);
    }
    const port = await freePort(own.port);
    env.KODA_DATA_DIR = own.data;
    env.KODA_DEV_PORT = String(port);
    const config = { productName: own.name, identifier: own.id, build: { devUrl: `http://localhost:${port}` } };
    args.push("--config", JSON.stringify(config));
    console.log(`${own.name}: port ${port}, data in ${own.data}`);
  } else if (seed) {
    throw new Error("--seed is for a worktree's Koda Dev: this one has ~/.koda-dev itself.");
  }

  // In a process group of its own, so stopping it takes cargo, the app and Vite with it: a signal to tauri alone leaves
  // those running. The terminal's Ctrl-C then reaches only this script, which passes it on.
  const tauri = spawn(join(root, "node_modules/.bin/tauri"), [...args, ...rest], {
    cwd: root,
    env,
    stdio: "inherit",
    detached: true,
  });
  let stopping = false;
  const stop = async (code) => {
    if (stopping) return;
    stopping = true;
    await endGroup(tauri.pid);
    if (inWorktree) sweepSockets();
    process.exit(code);
  };
  for (const [signal, number] of Object.entries({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })) {
    process.on(signal, () => void stop(128 + number));
  }
  tauri.on("error", (e) => {
    console.error(`Couldn't run tauri (npm ci first?): ${e.message}`);
    process.exit(1);
  });
  tauri.on("exit", (code) => void stop(code ?? 1));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
