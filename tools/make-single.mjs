import { readFileSync, writeFileSync } from "node:fs";

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
let html = read("index.html");
html = html.replace(/<link rel="stylesheet" href="([^"?]+)[^"]*">/, (_, file) => `<style>${read(file)}</style>`);
// Deferred scripts must run after the page markup, so they move to the end of the body when inlined.
const scripts = [];
html = html.replace(/\s*<script defer src="([^"?]+)[^"]*"><\/script>/g, (_, file) => {
  scripts.push(`<script>${read(file).replace(/<\/script/gi, "<\\/script")}</script>`);
  return "";
});
html = html.replace("</body>", () => `${scripts.join("\n")}\n</body>`);
const out = new URL("../../ic86-practice-single.html", import.meta.url);
writeFileSync(out, html);
console.log(`Wrote ${out.pathname} (${html.length} bytes), scripts inlined: ${scripts.length}`);
