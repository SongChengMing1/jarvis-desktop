import { defineConfig, type Plugin } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

function pruneKatexLegacyFonts(): Plugin {
  return {
    name: "trove-prune-katex-legacy-fonts",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex(?:\.min)?\.css(?:$|\?)/.test(id)) return null;
      const pruned = code.replace(
        /,url\(fonts\/KaTeX_[^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g,
        "",
      );
      if (pruned === code) return null;
      return { code: pruned, map: null };
    },
  };
}

export default defineConfig(() => ({
  clearScreen: false,
  plugins: [pruneKatexLegacyFonts()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "shared-core",
              priority: 60,
              test: /vite\/preload-helper|[\\/]src[\\/](copyButton|settings|preferences|capsule|autostart|diagnostics|previewModels|desktopSettings|safeUrl|contextMenu)\.ts$/,
            },
            {
              name: "vendor-tauri",
              priority: 55,
              test: /[\\/]node_modules[\\/]@tauri-apps[\\/]/,
            },
            {
              name: "katex",
              priority: 50,
              test: /[\\/]node_modules[\\/]katex[\\/]/,
            },
            {
              name: "hljs",
              priority: 45,
              test: /[\\/]node_modules[\\/]highlight\.js[\\/]|[\\/]src[\\/]highlight\.ts$/,
            },
            {
              name: "markdown",
              priority: 40,
              test: /[\\/]src[\\/](markdown|math|chatSvg)\.ts$|[\\/]node_modules[\\/]marked[\\/]/,
            },
            {
              name: "cloud",
              priority: 35,
              test: /[\\/]src[\\/]cloud[^\\/]*\.ts$/,
            },
            {
              name: "note-markdown",
              priority: 25,
              test: /[\\/]src[\\/]noteMarkdown\.ts$/,
            },
            {
              name: "updater",
              priority: 20,
              test: /[\\/]src[\\/](updater|updaterState)\.ts$/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
