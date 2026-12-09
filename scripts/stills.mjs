// Dev tool: draws a few frames of a finished job with the current video engine, to check a look
// change without making a whole video. Usage: node scripts/stills.mjs <job dir> <out dir> <seconds...>
// (CAP=karaoke|pill|bold picks the caption style.)
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const dir = process.argv[2], out = process.argv[3];
const tl = JSON.parse(fs.readFileSync(path.join(dir, "timeline.json")));
const b = await chromium.launch({ args: ["--allow-file-access-from-files", "--disable-web-security", "--font-render-hinting=none"] });
const p = await b.newPage({ viewport: { width: tl.width || 1920, height: tl.height || 1080 } });
await p.goto(pathToFileURL(path.resolve("src/compositor/index.html")).href);
await p.evaluate((d) => window.__init(d), { ...tl, captionStyle: process.env.CAP || "karaoke", base: pathToFileURL(path.resolve(dir)).href + "/" });
for (const t of process.argv.slice(4).map(Number)) {
  await p.evaluate((t) => window.__seek(t), t);
  await p.waitForTimeout(150);
  await p.screenshot({ path: path.join(out, `cap-${t}.jpg`), type: "jpeg", quality: 80 });
}
await b.close();
