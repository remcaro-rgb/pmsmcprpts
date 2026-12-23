// Draws the app's icons from the goliatt mark. Run again only if the brand changes:
//   node scripts/icons.mjs     (needs Playwright and its Chromium)
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const assets = fileURLToPath(new URL("../assets/", import.meta.url));

const g = (color) => `<circle cx="47" cy="44" r="14.5" fill="none" stroke="${color}" stroke-width="9"/>
  <path d="M62 20h9v10z" fill="${color}"/><path d="M29 62a18 18 0 0 0 36 0a18 8 0 0 1-36 0z" fill="${color}"/>`;
const svg = (body, box = "0 0 100 100") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" width="1024" height="1024">${body}</svg>`;

const icons = {
  "icon.png": svg(`<rect width="100" height="100" fill="#0468BF"/>${g("#fff")}`),
  // Android crops this one to its own shape: the mark keeps to the middle two thirds.
  "icon-foreground.png": svg(g("#fff"), "-18 -18 136 136"),
  "splash.png": svg(`<rect width="100" height="100" rx="22" fill="#0468BF"/>${g("#fff")}`),
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
for (const [name, markup] of Object.entries(icons)) {
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${markup}`);
  await page.screenshot({ path: assets + name, omitBackground: true });
}
await browser.close();
