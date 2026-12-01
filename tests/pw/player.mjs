// the real YouTube player inside the sandbox: plays, and the transcript line follows it
import { chromium } from "playwright";
const b = await chromium.launch({ channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required"] });
const p = await (await b.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US" })).newPage();
await p.goto("http://127.0.0.1:8788/?v=8jPQjjsBbIc"); await p.waitForSelector("#tr p", { state: "attached" });
await p.click("#tabTr"); await p.locator("#tr .ts").nth(3).click();
await p.waitForTimeout(9000);
console.log("highlighted:", await p.locator("#tr p.now .ts").textContent().catch(() => "none"));
await p.screenshot({ path: "/tmp/yt/player.png" });
await b.close();
