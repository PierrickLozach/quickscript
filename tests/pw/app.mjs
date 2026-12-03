// Quickscri.pt - the page end to end in Chrome, Firefox and WebKit, with the API simulated (no YouTube,
// no AI), under the production headers of the local server. Usage: node app.mjs [chrome|firefox|webkit|all]
import { chromium, firefox, webkit } from "playwright";
import fs from "node:fs";
const SITE = (process.env.QS_SITE || "http://127.0.0.1:8788").replace(/\/$/, "");
const which = process.argv[2] || "all";
const engines = { chrome: () => chromium.launch({ channel: "chrome" }), firefox: () => firefox.launch(), webkit: () => webkit.launch() };
let failed = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) failed++; };
const ID = "AbCdEfGhIjK", ID2 = "ZyXwVuTsRqP";

const segments = [];
for (let i = 0; i < 60; i++) segments.push([i * 4000 + 500, i % 5 === 4 ? `Sentence ${i} ends here.` : `words of line ${i}`]);
const transcript = (id, track = ".en") => ({ id, title: id === ID ? "A test video <b>bold</b>" : "Second video", channel: "Test channel", seconds: 245, track,
  tracks: [{ key: ".en", code: "en", name: "English", auto: false }, { key: "a.fr", code: "fr", name: "French", auto: true }],
  segments: track === "a.fr" ? [[0, "bonjour tout le monde"], [5000, "deuxième ligne"]] : segments });
const HOSTILE = '- The gist of the <img src=x onerror="window.__xss=1"> video, see javascript:alert(1).\n\n' +
  "- **First point:** something said at the start. [0:04]\n- **Second point:** <script>window.__xss=2</script> more [1:05].\n* **Third:** in a long video (2:03:04)\n";

for (const [label, launch] of Object.entries(engines)) {
  if (which !== "all" && which !== label) continue;
  console.log("== " + label);
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [], calls = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/youtube|ytimg|ERR_|net::|Failed to load resource/i.test(m.text())) errors.push("console: " + m.text()); });
  let summaryMode = "ok";
  // no real YouTube during the test: pictures and the player answer empty
  await ctx.route(/i\.ytimg\.com|youtube-nocookie\.com/, (r) => r.fulfill({ status: 200, contentType: r.request().url().includes("ytimg") ? "image/gif" : "text/html", body: r.request().url().includes("ytimg") ? Buffer.from("R0lGODlhAQABAAAAACw=", "base64") : "<html><body>player</body></html>" }));
  await ctx.route(`${SITE}/api/transcript*`, (r) => {
    const u = new URL(r.request().url()); calls.push("T " + u.search);
    const v = u.searchParams.get("v");
    if (v === "NoCaptions00") return r.fulfill({ status: 404, contentType: "application/json", body: '{"error":"no_captions"}' });
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(transcript(v, u.searchParams.get("track") || ".en")) });
  });
  await ctx.route(`${SITE}/api/summary`, (r) => {
    const b = JSON.parse(r.request().postData() || "{}"); calls.push("S " + JSON.stringify(b));
    if (summaryMode === "busy") return r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"ai_busy"}' });
    if (summaryMode === "cut") return r.fulfill({ status: 200, contentType: "text/plain", body: "Half a summary" });
    const text = b.out === "fr" ? "L'essentiel.\n\n- **Point :** dit au début. [0:04]" : HOSTILE;
    return r.fulfill({ status: 200, contentType: "text/plain", headers: { "x-cut-at": b.v === ID2 ? "3600" : "" }, body: text + "\u001e" });
  });

  await page.goto(SITE + "/");
  ok(await page.locator("#result").isHidden(), "home: no result before a link");
  await page.fill("#url", "not a link"); await page.press("#url", "Enter");
  ok(calls.length === 0 && (await page.locator("#url").evaluate((e) => !e.validity.valid)), "not a link: nothing asked, the field says why");

  await page.fill("#url", `https://youtu.be/${ID}?si=share`); await page.press("#url", "Enter");
  await page.waitForSelector("#sum li");
  ok(calls[0] === `T ?v=${ID}&hl=en&refresh=1`, "transcript asked with the id and the page language");
  ok(calls[1] === `S ${JSON.stringify({ v: ID, track: ".en", out: "en", fresh: true })}`, "summary asked with id, track and language only (no text)");
  ok(new URL(page.url()).search === `?v=${ID}`, "address shows ?v=<id> (shareable)");
  ok((await page.textContent("#vTitle")) === "A test video <b>bold</b>", "title shown as text, not HTML");
  ok(await page.locator("#sum li").count() === 3 && await page.locator("#sum strong").count() === 3, "summary: 3 points with bold labels");
  ok(await page.locator("#sum .ts").count() === 3, "summary: 3 timestamp buttons");
  ok(await page.locator("#sum .ts").nth(2).textContent() === "2:03:04", "hour timestamp read from (h:mm:ss)");
  ok(await page.evaluate(() => !window.__xss && !document.querySelector("#sum img, #sum script, #sum a")), "hostile summary: no element, no script, no link created");
  ok((await page.textContent("#sum")).includes('<img src=x onerror="window.__xss=1">'), "hostile summary: shown as plain text");
  ok(!/\[1:05\]\./.test(await page.textContent("#sum li:nth-child(2)")) , "stray full stop after a timestamp dropped");
  ok((await page.textContent("#sumNote")).includes("AI"), "AI note under the summary");
  ok(await page.locator("#sum > p").first().textContent().then((t) => t.startsWith("The gist")), "gist written as a bullet shown as a paragraph");

  await page.locator("#sum .ts").nth(1).click();
  const src = await page.locator("#player iframe").getAttribute("src");
  ok(/youtube-nocookie\.com\/embed\/AbCdEfGhIjK\?.*start=65/.test(src), "timestamp plays the privacy-enhanced player from 1:05");
  ok(/allow-scripts/.test(await page.locator("#player iframe").getAttribute("sandbox")) && !/allow-top-navigation/.test(await page.locator("#player iframe").getAttribute("sandbox")), "player sandboxed (cannot navigate the page)");

  await page.click("#tabTr");
  ok(await page.locator("#pTr").isVisible() && await page.locator("#pSum").isHidden(), "Transcript tab");
  const paras = await page.locator("#tr p").count();
  ok(paras > 3 && paras < 60, `transcript grouped into ${paras} paragraphs`);
  ok(await page.locator("#track").isVisible(), "subtitle choice shown (2 tracks)");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#dlTxt")]);
  const txt = fs.readFileSync(await dl.path(), "utf8");
  ok(dl.suggestedFilename() === "A test video b bold b.txt" && txt.startsWith("[0:00] words of line 0"), "TXT download with timestamps, safe file name: " + dl.suggestedFilename() + " | " + txt.slice(0, 30));
  await page.uncheck("#ts");
  ok(await page.locator("#tr .ts").first().isHidden(), "timestamps hidden");
  const [dl2] = await Promise.all([page.waitForEvent("download"), page.click("#dlTxt")]);
  ok(!fs.readFileSync(await dl2.path(), "utf8").includes("[0:00]"), "TXT download without timestamps");
  const [dl3] = await Promise.all([page.waitForEvent("download"), page.click("#dlSrt")]);
  const srt = fs.readFileSync(await dl3.path(), "utf8");
  ok(/^1\n00:00:00,500 --> 00:00:04,500\nwords of line 0\n\n2\n/.test(srt), "SRT download");
  await page.check("#ts");
  await page.selectOption("#track", "a.fr");
  await page.waitForFunction(() => document.querySelector("#tr").textContent.includes("bonjour"));
  ok(calls.some((c) => c.includes("track=a.fr")), "other subtitles loaded on choice");

  await page.click("#tabSum");
  const before = calls.length;
  await page.selectOption("#sumLang", "fr");
  await page.waitForFunction(() => document.querySelector("#sum").textContent.includes("essentiel"));
  ok(calls.slice(before).some((c) => c.includes('"out":"fr"')), "summary language changed: new summary in French");
  const n2 = calls.length;
  await page.selectOption("#sumLang", "en");
  await page.waitForSelector("#sum li:nth-child(3)");
  ok(calls.length === n2, "back to English: summary from this browser's copy, no new request");

  // "Get transcript" on a video already done starts over: nothing is taken from a copy
  const n3 = calls.length;
  await page.fill("#url", `https://youtu.be/${ID}`); await page.click("#go button[type=submit]");
  for (let i = 0; i < 40 && !calls.slice(n3).some((c) => c.startsWith("S ")); i++) await page.waitForTimeout(100);
  await page.waitForSelector("#sum li:nth-child(3)");
  const again = calls.slice(n3);
  ok(again.some((c) => c.startsWith("T ") && c.includes("refresh=1")) && again.some((c) => c.startsWith("S ") && c.includes('"fresh":true')),
    "Get transcript again: transcript and summary asked again, bypassing every saved copy");

  // errors
  summaryMode = "busy";
  await page.goto(SITE + `/?v=${ID2}`);
  await page.waitForSelector("#sum .problem");
  ok((await page.textContent("#sum .problem")).includes("could not be written") && await page.locator("#sum .problem button").isVisible(), "AI busy: message and Try again");
  ok(await page.locator("#tr p").count() > 3, "AI busy: transcript still there");
  summaryMode = "ok";
  await page.click("#sum .problem button");
  await page.waitForSelector("#sum li");
  ok((await page.textContent("#sumNote")).includes("1:00:00"), "long video: note says where the summary stops");
  summaryMode = "cut";
  const third = (await page.$$eval("#sumLang option", (o) => o.map((x) => x.value))).find((v) => !["en", "fr"].includes(v));
  if (third) {
    await page.selectOption("#sumLang", third);
    await page.waitForSelector("#sumNote .warn");
    ok((await page.textContent("#sumNote")).includes(third === "en" ? "stopped" : "") && await page.locator("#sumNote .warn button").isVisible(), "interrupted summary: said, with Try again");
  } else console.log("skip interrupted summary (2 languages built)");
  summaryMode = "ok";
  await page.fill("#url", "https://www.youtube.com/watch?v=NoCaptions0"); // 11 chars id
  await ctx.unroute(`${SITE}/api/transcript*`);
  await ctx.route(`${SITE}/api/transcript*`, (r) => r.fulfill({ status: 404, contentType: "application/json", body: '{"error":"no_captions"}' }));
  await page.press("#url", "Enter");
  await page.waitForSelector("#sum .problem");
  ok((await page.textContent("#sum .problem")).includes("no subtitles") && await page.locator("#sum .problem button").count() === 0, "no subtitles: clear message, no pointless retry");

  // recent videos, kept in this browser
  await page.goto(SITE + "/");
  ok(await page.locator("#recent li").count() === 2, "recent videos listed on the home page");
  await page.click("#recent .link");
  ok(await page.locator("#recent").isHidden() && await page.evaluate(() => !Object.keys(localStorage).some((k) => k.startsWith("qs.s."))), "Clear removes the list and the saved summaries");

  // back button
  await ctx.unroute(`${SITE}/api/transcript*`);
  await ctx.route(`${SITE}/api/transcript*`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(transcript(new URL(r.request().url()).searchParams.get("v"))) }));
  await page.fill("#url", ID); await page.press("#url", "Enter");
  await page.waitForSelector("#sum li");
  await page.goBack();
  await page.waitForFunction(() => document.querySelector("#result").hidden);
  ok(true, "Back returns to the empty home page");

  // a video on another site, with no subtitles: progress while the audio is transcribed, then the transcript
  await ctx.unroute(`${SITE}/api/transcript*`);
  let polls = 0;
  const TINY = "data:image/jpeg;base64," + "A".repeat(200);
  await ctx.route(`${SITE}/api/transcript*`, (r) => {
    const u = new URL(r.request().url());
    calls.push("T " + u.search);
    if (u.searchParams.get("v")) return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(transcript(u.searchParams.get("v"))) });
    if (u.searchParams.get("url") !== "https://player.vimeo.com/video/76979871") return r.fulfill({ status: 400, contentType: "application/json", body: '{"error":"unsupported"}' });
    polls++;
    if (polls === 1) return r.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ pending: true, stage: "audio", progress: 0.4 }) });
    if (polls === 2) return r.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ pending: true, stage: "transcribing", progress: 0.5, eta: 30 }) });
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "", platform: "vimeo", url: "https://player.vimeo.com/video/76979871", title: "The New Vimeo Player",
      channel: "Vimeo Staff", seconds: 62, thumbnail: TINY, transcribed: true, track: "w.en", tracks: [{ key: "w.en", code: "en", name: "", auto: true, whisper: true }],
      segments: [[0, "Hello from Vimeo."], [65000, "A minute later."]] }) });
  });
  await page.goto(SITE + "/");
  await page.fill("#url", "https://vimeo.com/76979871"); await page.press("#url", "Enter");
  await page.waitForSelector("#sum .stage .bar-track");
  ok((await page.textContent("#sum .stage")).includes("40%"), "no subtitles: audio download progress shown");
  await page.waitForFunction(() => document.querySelector("#sum .stage")?.textContent.includes("Transcribing"), null, { timeout: 8000 });
  ok((await page.textContent("#sum .stage")).includes("0:30"), "transcribing: progress and time left shown");
  await page.waitForSelector("#sum li", { timeout: 10000 });
  ok(new URL(page.url()).searchParams.get("url") === "https://player.vimeo.com/video/76979871", "address shows ?url=<the video> (shareable)");
  ok(calls.some((c) => c.includes('"url":"https://player.vimeo.com/video/76979871"')), "summary asked with the link");
  ok(await page.locator("#player a.facade.other img").count() === 1 && (await page.textContent("#player")).includes("Vimeo"), "other site: its picture and an Open on Vimeo link, no embedded player");
  ok((await page.textContent("#sumNote")).includes("made from its audio"), "summary says the transcript was made from the audio");
  await page.click("#tabTr");
  ok((await page.textContent("#tr .note")).includes("made from its audio"), "transcript says it was made from the audio");
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#tr .ts").nth(1).click()]);
  ok(popup.url().startsWith("https://player.vimeo.com/video/76979871#t=65s"), "timestamp opens Vimeo at that moment: " + popup.url());
  await popup.close();
  await page.click("#tabSum");
  await page.goto(SITE + "/");
  ok((await page.textContent("#recent")).includes("The New Vimeo Player") && await page.locator("#recent .mark").count() === 1, "recent list keeps the Vimeo video");
  await page.fill("#url", "https://example.com/some/video"); await page.press("#url", "Enter");
  ok(await page.locator("#url").evaluate((e) => !e.validity.valid), "a site that is not supported: refused in the page");

  // right to left
  await page.evaluate(() => localStorage.setItem("qs.lang", "ar"));
  await page.goto(SITE + "/ar/").catch(() => {});
  if ((await page.evaluate(() => document.documentElement.lang)) === "ar") {
    ok((await page.evaluate(() => document.documentElement.dir)) === "rtl", "Arabic page right to left");
    await page.fill("#url", ID); await page.press("#url", "Enter"); await page.waitForSelector("#sum li");
    ok(true, "Arabic page loads a video");
  } else console.log("skip Arabic (built without it)");

  ok(errors.length === 0, "no script error and no CSP violation" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  await browser.close();
}
console.log(failed ? `${failed} FAILED` : "all page tests passed");
process.exit(failed ? 1 : 0);
