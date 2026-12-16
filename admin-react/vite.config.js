import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "/admin-new/",
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (
            id.includes("recharts") ||
            id.includes("d3-") ||
            id.includes("victory-vendor") ||
            id.includes("internmap") ||
            id.includes("decimal.js-light")
          ) {
            return "vendor-charts";
          }
          if (id.includes("lucide-react")) return "vendor-icons";
          if (
            id.includes("react") ||
            id.includes("@tanstack") ||
            id.includes("axios")
          ) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": "http://localhost:3001",
      "/admin/otp": "http://localhost:3001",
    },
  },
});
