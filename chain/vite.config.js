import { defineConfig } from "vite";

// Builds the browser chain adapter into web/chain/ (served statically by the game server).
export default defineConfig({
  base: "/chain/",
  build: {
    outDir: "../web/chain",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    lib: { entry: "adapter.js", formats: ["es"], fileName: () => "adapter.js" },
  },
  worker: { format: "es" },
});
