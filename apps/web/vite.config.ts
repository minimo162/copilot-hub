import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    target: "es2022",
    // CSP default-src 'self'：小さな資産も data: URI にせずファイルで出す
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 900,
  },
});
