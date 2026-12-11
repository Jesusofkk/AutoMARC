import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Configuracao Vite para build estatico no GitHub Pages (base relativa "./")
export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@rtc-barcode": path.resolve(__dirname, "../../packages/rtc-barcode/src"),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      allow: [path.resolve(__dirname, "../..")],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
