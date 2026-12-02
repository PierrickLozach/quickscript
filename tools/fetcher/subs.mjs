/* Quickscri.pt fetcher - subtitle and audio parsing (no dependency). Shared shape with the Worker:
 * a transcript is [[startMs, text], ...] in order. */

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const unescape = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
  return ENT[e.toLowerCase()] ?? m;
});
const clean = (s) => unescape(String(s).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
const time = (t) => {
  const p = t.replace(",", ".").split(":").map(Number);
  return Math.round((p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]) * 1000);
};
function tidy(out) {
  out.sort((a, b) => a[0] - b[0]);
  const res = [];
  for (const x of out) if (x[1] && !(res.length && res[res.length - 1][1] === x[1])) res.push(x);
  return res;
}

/** YouTube's json3 subtitles. */
export function parseJson3(txt) {
  let j; try { j = JSON.parse(txt); } catch (e) { return []; }
  const out = [];
  for (const ev of (j && j.events) || []) {
    if (!ev || !Array.isArray(ev.segs)) continue;
    const text = clean(ev.segs.map((s) => (s && typeof s.utf8 === "string" ? s.utf8 : "")).join(""));
    if (text) out.push([Math.max(0, Math.round(+ev.tStartMs || 0)), text]);
  }
  return tidy(out);
}

/** WebVTT and SRT. YouTube-style "rolling" automatic captions repeat the previous line in each cue:
 * only the new lines are kept, and the 10 ms filler cues are dropped. */
export function parseCues(txt) {
  const out = []; let prev = [];
  for (const block of String(txt).replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const m = lines[i].match(/^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/);
    if (!m) continue;
    const start = time(m[1]), end = time(m[2]);
    const text = lines.slice(i + 1).map(clean).filter(Boolean);
    if (end - start < 50 || !text.length) continue;
    const fresh = text.filter((l) => !prev.includes(l));
    prev = text;
    if (fresh.length) out.push([start, fresh.join(" ")]);
  }
  return tidy(out);
}

/** Speech-recognition lines: [[ms, text]] without music/silence markers; [] when only Whisper's usual
 * inventions over audio without speech were heard ("Thank you.", "Thanks for watching"…). */
const FILLER = /^(thank you( (so much|very much|for watching))?|thanks for watching|you|bye|subtitles by .*|merci( beaucoup)?|sous-titr.*|untertitel.*|gracias)[.!]*$/i;
export function cleanSpeech(segs) {
  const out = [];
  for (const [ms, raw] of segs) {
    const text = clean(raw);
    if (!text || /^[\[(*♪].*[\])*♪]$/.test(text)) continue;
    out.push([Math.max(0, Math.round(+ms || 0)), text]);
  }
  const res = tidy(out);
  return res.every(([, t]) => FILLER.test(t)) ? [] : res;
}

/** whisper.cpp's JSON output. */
export function parseWhisper(txt) {
  let j; try { j = JSON.parse(txt); } catch (e) { return { lang: "", segments: [] }; }
  const segs = ((j && j.transcription) || []).map((s) => [s && s.offsets && s.offsets.from, s && s.text]);
  return { lang: String((j && j.result && j.result.language) || ""), segments: cleanSpeech(segs) };
}

export function parseSubs(txt, ext) {
  if (ext === "json3") return parseJson3(txt);
  return parseCues(txt);
}
