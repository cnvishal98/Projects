import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// `npm run dev`        -> talks to the FastAPI backend on :8000 through /api
// `npm run build:demo` -> static build with the masked demo data bundled (no backend needed)
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  base: mode === "demo" ? "./" : "/",
  publicDir: mode === "demo" ? "public-demo" : "public",
  server: { proxy: { "/api": "http://127.0.0.1:8000" } },
  build: { outDir: mode === "demo" ? "dist-demo" : "dist", chunkSizeWarningLimit: 2000 },
}));
