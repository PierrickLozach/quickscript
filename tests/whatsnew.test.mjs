// What's new: the page exists in English and French, every entry has a real date and the newest comes first,
// both languages tell the same entries, the page header (published, modified) matches its entries, every page of the
// site links to it in its footer (the ten other languages to the English page), it is in the sitemap, and the link
// to the source's history is there only when the site has a public source.
// Run after the build: node tests/whatsnew.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfg = JSON.parse(fs.readFileSync(path.join(root, "site/site.json"), "utf8"));
const pub = (...p) => path.join(root, "site/public", ...p);
let fails = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fails++; };
const MONTHS = { en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  fr: ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"] };
const entries = (html) => [...html.matchAll(/<h2>(.*?)<time datetime="([^"]+)">([^<]+)<\/time><\/h2>/gs)].map((m) => ({ title: m[1].trim(), iso: m[2], shown: m[3] }));
const shownToIso = (s, l) => { const m = /^(\d{1,2})(?:er)? (\S+) (\d{4})$/.exec(s); if (!m) return null; const i = MONTHS[l].indexOf(m[2]); return i < 0 ? null : `${m[3]}-${String(i + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`; };
const header = (l) => { const raw = fs.readFileSync(path.join(root, "site/pages", l, "whats-new.html"), "utf8"); const m = /^\s*<!--(.*?)-->/s.exec(raw); return Object.fromEntries([...m[1].matchAll(/^\s*([a-z]+):\s*(.*?)\s*$/gm)].map((x) => [x[1], x[2]])); };

const page = { en: fs.readFileSync(pub("whats-new.html"), "utf8"), fr: fs.readFileSync(pub("fr", "whats-new.html"), "utf8") };
const list = { en: entries(page.en), fr: entries(page.fr) };
for (const l of ["en", "fr"]) {
  const e = list[l];
  ok(e.length >= 3, `${l}: ${e.length} dated entries`);
  ok(e.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.iso) && !Number.isNaN(Date.parse(x.iso))), `${l}: every date is a real date`);
  const off = e.find((x) => shownToIso(x.shown, l) !== x.iso);
  ok(!off, `${l}: the date shown is the datetime of its entry, in the language's own month names` + (off ? ` (“${off.shown}” is not ${off.iso})` : ""));
  ok(e.every((x, i) => !i || e[i - 1].iso >= x.iso), `${l}: newest first`);
  ok(e.every((x) => x.iso <= new Date().toISOString().slice(0, 10)), `${l}: no date in the future`);
  const h = header(l);
  ok(h.modified === e[0].iso && h.published === e[e.length - 1].iso, `${l}: the header says published ${h.published} (oldest entry ${e[e.length - 1].iso}) and modified ${h.modified} (newest entry ${e[0].iso})`);
  ok(!/\{\{[a-z.]+\}\}/.test(page[l]), `${l}: no {{variable}} left in the page`);
  ok((page[l].match(/<ul>/g) || []).length === e.length && !/<li>\s*<\/li>/.test(page[l]), `${l}: one list per entry, no empty item`);
  ok(/application\/ld\+json/.test(page[l]) && /<title>[^<]+<\/title>/.test(page[l]), `${l}: structured data and a title`);
}
ok(JSON.stringify(list.en.map((x) => x.iso)) === JSON.stringify(list.fr.map((x) => x.iso)), "English and French tell the same entries (same dates, same order)");
ok(/<title>(?!.*Nouveaut)/.test(page.en) && /Nouveaut/.test(page.fr), "each page has its own title");
for (const l of ["en", "fr"]) {            // the same number of bullets, links and bold words
  const n = (h, re) => (h.match(re) || []).length;
  const a = page.en, b = page.fr;
  if (l === "fr") { ok(n(a, /<li>/g) === n(b, /<li>/g), `bullets: ${n(a, /<li>/g)} in English, ${n(b, /<li>/g)} in French`); ok(n(a, /<a /g) === n(b, /<a /g), "links: the same number in both"); ok(n(a, /<b>/g) === n(b, /<b>/g), "bold words: the same number in both"); }
}
// the link to the history of the source, only with a public source
const hasHistory = /commits\/main/.test(page.en) && /commits\/main/.test(page.fr);
ok(cfg.source ? hasHistory && page.en.includes(cfg.source + "/commits/main") : !/commits\/main|github\.com/.test(page.en + page.fr), cfg.source ? "the source's history is linked" : "no source address: no link to a GitHub history");
// the footer of every page of every language
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? (f.name === "app" || f.name === "assets" ? [] : walk(path.join(d, f.name))) : f.name.endsWith(".html") ? [path.join(d, f.name)] : []));
let pages = 0, wrong = [];
for (const f of walk(pub())) {
  const rel = path.relative(pub(), f), lang = rel.includes("/") ? rel.split("/")[0] : cfg.default_language;
  const html = fs.readFileSync(f, "utf8");
  const m = /<footer[\s\S]*?<\/footer>/.exec(html);
  if (!m) continue;
  pages++;
  const want = lang === "fr" ? "/fr/whats-new" : "/whats-new";
  if (!m[0].includes(`<a href="${want}">`)) wrong.push(`${rel} (wants ${want})`);
}
ok(pages >= 12 * 6 && wrong.length === 0, `the footer of ${pages} pages links to What's new (fr → /fr/whats-new, the ten other languages → /whats-new)` + (wrong.length ? ": " + wrong.slice(0, 3).join(", ") : ""));
const footerWord = (l) => JSON.parse(fs.readFileSync(path.join(root, "site/i18n", `${l}.json`), "utf8")).footer_whatsnew;
ok(cfg.languages.every((l) => footerWord(l) && footerWord(l).trim()), "the footer word exists in all " + cfg.languages.length + " languages");
ok(cfg.languages.filter((l) => l !== "en").every((l) => footerWord(l) !== footerWord("en")), "…and is translated (none left in English)");
const sm = fs.readFileSync(pub("sitemap.xml"), "utf8");
ok(sm.includes(cfg.url + "/whats-new") && sm.includes(cfg.url + "/fr/whats-new") && !cfg.languages.filter((l) => !["en", "fr"].includes(l)).some((l) => sm.includes(`/${l}/whats-new`)), "the sitemap lists the English and French pages, and no page that does not exist");
const hl = [...page.en.matchAll(/hreflang="([^"]+)"/g)].map((x) => x[1]).join();
ok(hl === "en,fr,x-default", "hreflang: English, French and x-default only (" + hl + ")");
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
