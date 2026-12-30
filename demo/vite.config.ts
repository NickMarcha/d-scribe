import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const DARK = "@media (prefers-color-scheme: dark)";

/** The website is dark for everyone, so the demo uses the app's dark colors whatever the visitor's system says. */
function alwaysDark(): Plugin {
  return {
    name: "always-dark",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]src[\\/]App\.css$/.test(id)) return;
      if (!code.includes(DARK)) this.error(`App.css no longer has "${DARK}"; update demo/vite.config.ts`);
      return code.replace(DARK, "@media all");
    },
  };
}

// Builds the app with a sample backend into site/demo, which the website shows in a frame.
export default defineConfig({
  root: __dirname,
  base: "./",
  plugins: [alwaysDark(), react()],
  build: { outDir: "../site/demo", emptyOutDir: true },
});
