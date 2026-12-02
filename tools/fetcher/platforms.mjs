/* Quickscri.pt - the video sites the tool accepts (the Worker and the fetcher use the same list:
 * tests/unit.test.mjs checks the two copies are identical). Anything else is refused before any
 * request is made, and yt-dlp runs without its "generic" extractor, so a link can never make the
 * fetcher open an arbitrary address (SSRF). */

export const PLATFORMS = [
  { key: "youtube", name: "YouTube", hosts: ["youtube.com", "youtu.be", "youtube-nocookie.com"] },
  { key: "vimeo", name: "Vimeo", hosts: ["vimeo.com"] },
  { key: "dailymotion", name: "Dailymotion", hosts: ["dailymotion.com", "dai.ly"] },
  { key: "tiktok", name: "TikTok", hosts: ["tiktok.com"] },
  { key: "x", name: "X", hosts: ["x.com", "twitter.com"] },
  { key: "instagram", name: "Instagram", hosts: ["instagram.com"] },
  { key: "facebook", name: "Facebook", hosts: ["facebook.com", "fb.watch"] },
  { key: "twitch", name: "Twitch", hosts: ["twitch.tv"] },
  { key: "ted", name: "TED", hosts: ["ted.com"] },
  { key: "loom", name: "Loom", hosts: ["loom.com"] },
  { key: "rumble", name: "Rumble", hosts: ["rumble.com"] },
  { key: "soundcloud", name: "SoundCloud", hosts: ["soundcloud.com"] },
  { key: "linkedin", name: "LinkedIn", hosts: ["linkedin.com"] },
  { key: "reddit", name: "Reddit", hosts: ["reddit.com", "redd.it"] },
  { key: "streamable", name: "Streamable", hosts: ["streamable.com"] },
  { key: "bilibili", name: "Bilibili", hosts: ["bilibili.com", "b23.tv"] },
  { key: "arte", name: "ARTE", hosts: ["arte.tv"] },
  { key: "archive", name: "Internet Archive", hosts: ["archive.org"] },
  { key: "kick", name: "Kick", hosts: ["kick.com"] },
  { key: "bluesky", name: "Bluesky", hosts: ["bsky.app"] },
];

const MAX_URL = 600;

/** The platform of a link, or null. Only https (http is upgraded), no user, no port, a listed host or one of its subdomains. */
export function platformOf(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > MAX_URL) return null;
  // tabs, line breaks, spaces or other control characters inside a link: refused, not silently removed
  if (/[\u0000-\u0020\u007f-\u00a0\u2028\u2029]/.test(s)) return null;
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : "https://" + s); } catch (e) { return null; }
  if (u.protocol === "http:") u.protocol = "https:";
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  for (const p of PLATFORMS) {
    if (p.hosts.some((h) => host === h || host.endsWith("." + h))) {
      u.hash = "";
      // vimeo.com/<id> needs a login for yt-dlp's web client; the player address of the same video does not
      const vm = p.key === "vimeo" && u.pathname.match(/^\/(?:.*\/)?(\d{5,12})(?:\/([0-9a-f]{6,20}))?\/?$/);
      if (vm && host !== "player.vimeo.com") return { ...p, url: `https://player.vimeo.com/video/${vm[1]}${vm[2] ? "?h=" + vm[2] : ""}` };
      return { ...p, url: u.toString() };
    }
  }
  return null;
}

/** A link to the original video at a given second, where the site supports it (else the plain link). */
export function linkAt(platform, url, sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  try {
    const u = new URL(url);
    if (platform === "vimeo") { u.hash = `t=${sec}s`; return u.toString(); }
    if (platform === "dailymotion") { u.searchParams.set("start", String(sec)); return u.toString(); }
    if (platform === "twitch") { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); u.searchParams.set("t", `${h}h${m}m${sec % 60}s`); return u.toString(); }
    if (platform === "youtube") { u.searchParams.set("t", `${sec}s`); return u.toString(); }
    return u.toString();
  } catch (e) { return url; }
}
