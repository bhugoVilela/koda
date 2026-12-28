import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;
// A worktree's Koda Dev has its own (scripts/app-dev.mjs).
const port = Number(process.env.KODA_DEV_PORT) || 1420;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  // Shiki's grammars load on demand, one chunk per language; the C++ one is ~800 kB.
  build: { chunkSizeWarningLimit: 900 },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: port + 1,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`, and a worktree's Koda Dev's data
      ignored: ["**/src-tauri/**", "**/.koda-dev/**"],
    },
  },
  // That data can have checkouts of repos, with tests of their own.
  test: { exclude: [...configDefaults.exclude, ".koda-dev/**"] },
}));
