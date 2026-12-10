import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// Switchboard serves the built app under /app/. The dev server sends the API to a local switchboard
// (SWITCHBOARD_API, default http://localhost:8080), so the browser sees one origin and needs no CORS.
const api = process.env.SWITCHBOARD_API ?? "http://localhost:8080";

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  base: "/app/",
  plugins: [react(), tailwindcss()],
  server: { port: 5180, strictPort: true, proxy: { "/api": api, "/connect": api, "/mcp": api, "/healthz": api } },
  build: { target: "es2022" },
});
