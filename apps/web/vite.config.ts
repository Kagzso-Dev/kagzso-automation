import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Read the repo-root .env (shared with the API). Only VITE_* variables reach the browser.
const envDir = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig(({ mode, command }) => ({
  plugins: [react()],
  envDir,
  // "true" on the dev server, or when set in .env. Always a fixed value, so a normal build drops the preview page's code and
  // sample data. (Not import.meta.env.DEV: NODE_ENV=development in .env makes that true in a build as well.)
  define: {
    "import.meta.env.VITE_FOLLOWUPS_REDESIGN_PREVIEW": JSON.stringify(
      String(command === "serve" || loadEnv(mode, envDir, "VITE_").VITE_FOLLOWUPS_REDESIGN_PREVIEW === "true"),
    ),
  },
  server: {
    port: 5173,
    // Fail loudly if 5173 is taken instead of silently drifting to 5174 —
    // a second dev server on a stray port talks to a stale API and hides
    // that another instance is already running. Free the port first:
    //   npm run dev:kill
    strictPort: true,
    proxy: {
      "/api": { target: "http://localhost:4000", changeOrigin: true },
      "/health": { target: "http://localhost:4000", changeOrigin: true },
    },
  },
}));
