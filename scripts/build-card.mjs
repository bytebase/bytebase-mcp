// Builds the confirmation card (docs/DESIGN.md, D10): bundles src/card/card.ts
// with the MCP Apps SDK into one script and writes it into dist/card.html.
// The view's default content security policy loads nothing from outside, so
// the page carries all of its code.
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.join(import.meta.dirname, "..");
const bundled = await build({
  entryPoints: [path.join(root, "src", "card", "card.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
});
// A closing script tag inside the bundle would end the inline script early.
const script = bundled.outputFiles[0].text.replaceAll("</script", "<\\/script");
const html = fs.readFileSync(path.join(root, "src", "card", "card.html"), "utf8");
if (!html.includes("/*CARD_SCRIPT*/")) throw new Error("src/card/card.html has no /*CARD_SCRIPT*/ marker");
fs.writeFileSync(path.join(root, "dist", "card.html"), html.replace("/*CARD_SCRIPT*/", () => script));
