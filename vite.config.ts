import { readFile } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const virtualManifest = "virtual:bncm-plugin-manifest";
const resolvedManifest = "\0" + virtualManifest;

export default defineConfig({
  envFile: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  plugins: [
    vue(),
    {
      name: "bncm-manifest-plugin",
      resolveId(id) { if (id === virtualManifest) return resolvedManifest; },
      async load(id) {
        if (id === resolvedManifest) return "export default " + await readFile("manifest.json", "utf8");
      },
      async generateBundle(_options, bundle) {
        const manifest = await readFile("manifest.json", "utf8");
        const style = bundle["style.css"];
        const shell = bundle["am-shell.js"];
        if (style?.type === "asset" && shell?.type === "chunk") {
          const css = typeof style.source === "string" ? style.source : new TextDecoder().decode(style.source);
          shell.code += ";(function(){var s=document.createElement('style');s.id='amshell-styles';s.textContent=" + JSON.stringify(css) + ";document.head.appendChild(s);})();\n";
        }
        this.emitFile({ type: "asset", fileName: "manifest.json", source: manifest });
      },
    },
  ],
  build: {
    target: ["chrome91", "safari15"],
    lib: { entry: "src/index.ts", name: "amshell", fileName: "am-shell", formats: ["es"] },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
