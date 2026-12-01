// no page wider than a phone screen, in every language, with a long title in the recent list
import { chromium, webkit } from "playwright";
const langs = ["", "fr/", "es/", "pt/", "de/", "nl/", "it/", "pl/", "ar/", "he/", "zh/", "ja/"];
let bad = 0;
for (const [name, eng] of [["chrome", () => chromium.launch({ channel: "chrome" })], ["webkit", () => webkit.launch()]]) {
  const b = await eng();
  const ctx = await b.newContext({ viewport: { width: 360, height: 780 }, isMobile: name === "chrome" });
  await ctx.addInitScript(() => { localStorage.setItem("qs.lang", JSON.stringify("x")); localStorage.setItem("qs.recent", JSON.stringify([{ id: "8jPQjjsBbIc", title: "How to stay calm when you know you'll be stressed | Daniel Levitin | TED and a very very long title", channel: "TED" }])); });
  const p = await ctx.newPage();
  for (const l of langs) for (const page of ["", "privacy", "about"]) {
    await p.goto("http://127.0.0.1:8788/" + l + page); await p.waitForTimeout(150);
    const w = await p.evaluate(() => document.documentElement.scrollWidth);
    if (w > 360) { bad++; console.log(`FAIL ${name} /${l}${page}: ${w}px wide`); }
  }
  await p.screenshot({ path: `/tmp/yt/ov-${name}.png` });
  await b.close();
}
console.log(bad ? `${bad} FAILED` : "no page wider than the screen (12 languages, 3 pages, Chrome + WebKit)");
