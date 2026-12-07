"""Build the deployable website in site/public from:
  site/web/              the page script, stylesheet and icons    -> public/assets/
  site/i18n/<lang>.json  every word of the site, one file per language
  site/site.json         name, address, publisher, host, languages
The same build as Quicktou.ch's, Quickpho.to's and Quickcli.ps's sites: canonical and hreflang links,
structured data (JSON-LD) on every page, sitemap, robots.txt (search yes, AI training no), security
headers and Content Security Policy, security.txt, the workers.dev address never indexed.
It stops on a missing translation, a duplicate title or a page without structured data.
Usage: python3 tools/build_site.py [--url https://your-domain.com] [--langs en,fr]"""
import datetime, hashlib, html, json, pathlib, re, shutil, sys
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
WEB, PUB, I18N = SITE / "web", SITE / "public", SITE / "i18n"

cfg = json.loads((SITE / "site.json").read_text())
if "--url" in sys.argv: cfg["url"] = sys.argv[sys.argv.index("--url") + 1]
cfg["url"] = cfg["url"].rstrip("/")
LANGS = cfg["languages"]
if "--langs" in sys.argv: LANGS = [x for x in sys.argv[sys.argv.index("--langs") + 1].split(",") if x]
DEFAULT = cfg["default_language"]
T = {l: json.loads((I18N / f"{l}.json").read_text()) for l in LANGS}
# every language has every text of the default one (tools/check_i18n.py says which are missing)
def _keys(d, p=""):
    for k, v in d.items():
        if isinstance(v, dict): yield from _keys(v, p + k + ".")
        else: yield p + k
for l in LANGS:
    missing = set(_keys(T[DEFAULT])) - set(_keys(T[l]))
    if missing: sys.exit(f"{l}.json is missing: {', '.join(sorted(missing))}")
HOST = urlparse(cfg["url"]).hostname
root_of = lambda l: "/" if l == DEFAULT else f"/{l}/"
url_of = lambda l, slug: root_of(l) + ("" if slug == "index" else slug)
SOURCE = cfg.get("source", "")
PAGES = ["index", "about", "privacy", "terms", "legal", "contact", "whats-new", "404"]
NEWS = ["en", "fr"]          # What's new is written in these languages (site/pages/<lang>/whats-new.html); the others link to the English page
PREFIX = {"about": "about", "privacy": "privacy", "terms": "terms", "legal": "legal", "contact": "contact", "404": "nf"}
TYPES = {"about": "AboutPage", "contact": "ContactPage"}

def news_page(l):
    """What's new in language l: its header comment (title, description, published, modified) and its HTML."""
    raw = (SITE / "pages" / l / "whats-new.html").read_text()
    m = re.match(r"\s*<!--(.*?)-->\s*", raw, re.S)
    meta = dict(re.findall(r"^\s*([a-z]+):\s*(.*?)\s*$", m.group(1), re.M))
    for k in ("title", "description", "published", "modified"):
        if not meta.get(k): sys.exit(f"site/pages/{l}/whats-new.html: no {k} in the header comment")
    return meta, raw[m.end():]

def date_in(l, d=None):
    d = d or datetime.date.today()
    return d.isoformat() if l in ("zh", "ja") else d.strftime("%d/%m/%Y") if l != "en" else d.strftime("%B %-d, %Y")

def blocks(text):
    """<!-- source:on --> … <!-- /source:on --> is kept only when the source code has a public address
    (site.json "source"), source:off the opposite (same as Quicktou.ch's build)."""
    return re.sub(r"[ \t]*<!-- source:(on|off) -->\n?(.*?)[ \t]*<!-- /source:\1 -->\n?", lambda m: m.group(2) if (m.group(1) == "on") == bool(SOURCE) else "", text, flags=re.S)

def fill(text, l, escape=True):
    vals = {"name": T[l]["site_name"], "root": root_of(l), "updated": date_in(l), "url": cfg["url"], "host": cfg["host"], "domain": HOST, "source": SOURCE,
            "publisher.name": cfg["publisher"]["name"], "publisher.email": cfg["publisher"]["email"]}
    return re.sub(r"\{\{([a-z.]+)\}\}", lambda m: html.escape(vals[m.group(1)]) if escape else vals[m.group(1)], blocks(text))

_text = lambda h: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", h))).strip()
ld = lambda x: '<script type="application/ld+json">' + json.dumps(x, ensure_ascii=False).replace("</", "<\\/") + "</script>\n"

def jsonld(l, slug, title, desc, path, h1):
    if slug == "404": return ""
    url, name = cfg["url"], T[l]["site_name"]
    org_id, site_id = url + "/#organization", url + "/#website"
    author = {"@type": "Person", "name": cfg["publisher"]["name"], "url": url + url_of(l, "about")}
    org = {"@type": "Organization", "@id": org_id, "name": name, "url": url + "/", "logo": {"@type": "ImageObject", "url": url + "/icon.png"},
           "email": cfg["publisher"]["email"], "founder": author,
           "contactPoint": {"@type": "ContactPoint", "contactType": "customer support", "email": cfg["publisher"]["email"], "url": url + url_of(l, "contact"), "availableLanguage": LANGS}}
    if SOURCE: org["sameAs"] = [SOURCE]
    home = {"@type": "ListItem", "position": 1, "name": name, "item": url + root_of(l)}
    if slug == "index":
        app = {"@type": "WebApplication", "@id": url + "/#app", "name": name, "url": url + root_of(l), "description": desc,
               "applicationCategory": "MultimediaApplication", "applicationSubCategory": "YouTube transcript and summary", "operatingSystem": "Any (web browser)",
               "browserRequirements": "Chrome, Edge, Firefox or Safari", "offers": {"@type": "Offer", "price": "0", "priceCurrency": "EUR"},
               "isAccessibleForFree": True, "inLanguage": LANGS, "author": author, "publisher": {"@id": org_id}, "image": url + "/icon.png"}
        faq = {"@type": "FAQPage", "name": T[l]["faq_title"] + " – " + name, "inLanguage": l, "url": url + path + "#faq",
               "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a in T[l]["faq"]]}
        site = {"@type": "WebSite", "@id": site_id, "name": name, "url": url + root_of(l), "description": desc, "inLanguage": l, "publisher": {"@id": org_id}}
        return "".join(ld({"@context": "https://schema.org", **x}) for x in (org, site, app, faq))
    page = {"@context": "https://schema.org", "@type": TYPES.get(slug, "WebPage"), "@id": url + path, "url": url + path, "name": title, "description": desc,
            "inLanguage": l, "isPartOf": {"@type": "WebSite", "@id": site_id, "name": name, "url": url + root_of(l)}, "publisher": {"@type": "Organization", "@id": org_id, "name": name}}
    if slug == "about": page["mainEntity"] = author
    if slug == "contact": page["mainEntity"] = {k: v for k, v in org.items() if k != "founder"}
    crumbs = {"@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": [home, {"@type": "ListItem", "position": 2, "name": h1, "item": url + path}]}
    return ld(page) + ld(crumbs)

# ---------------------------------------------------------------- files
if PUB.exists(): shutil.rmtree(PUB)
(PUB / "assets").mkdir(parents=True)
for f in ("app.js", "site.js", "lang.js", "style.css", "favicon.svg"): shutil.copy(WEB / f, PUB / "assets" / f)
# the list of video sites: one file, used by the Worker, the page and the fetcher (tools/fetcher/platforms.mjs is a copy)
shutil.copy(SITE / "src" / "platforms.js", PUB / "assets" / "platforms.js")
if (ROOT / "tools" / "fetcher" / "platforms.mjs").read_bytes() != (SITE / "src" / "platforms.js").read_bytes():
    sys.exit("tools/fetcher/platforms.mjs differs from site/src/platforms.js: copy it again")
shutil.copy(WEB / "icon.png", PUB / "icon.png")
shutil.copy(ROOT / "LICENSE", PUB / "LICENSE.txt")
ver = hashlib.sha256(b"".join((WEB / f).read_bytes() for f in sorted(p.name for p in WEB.iterdir() if p.is_file())) + (SITE / "src" / "platforms.js").read_bytes()).hexdigest()[:10]

GLOBE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>'
LAYOUT = """<!doctype html>
<html lang="{lang}" dir="{dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<meta name="description" content="{description}">
{robots}<link rel="canonical" href="{url}{path}">
{alternates}
<script src="/assets/lang.js?v={ver}"></script>
<meta property="og:type" content="website">
<meta property="og:site_name" content="{name}">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{description}">
<meta property="og:url" content="{url}{path}">
<meta property="og:locale" content="{locale}">
<meta property="og:image" content="{url}/icon.png">
<meta name="twitter:card" content="summary">
<meta name="theme-color" content="#1e8ef0">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/icon.png" type="image/png">
<link rel="apple-touch-icon" href="/icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="stylesheet" href="/assets/style.css?v={ver}">
<script type="module" src="/assets/site.js?v={ver}"></script>
{scripts}{jsonld}</head>
<body data-page="{page}">
<a class="skip" href="#main">{skip}</a>
<header class="site-header"><div class="wrap">
  <a class="brand" href="{root}"><span class="logo" aria-hidden="true"></span>{name}</a>
  <nav class="site-nav" aria-label="{name}"><a href="{root}">{nav_home}</a><a href="{root}about">{nav_about}</a><a href="{root}#faq">{nav_faq}</a></nav>
  <label class="lang-switch">{globe}<span class="visually-hidden">{language}</span><select id="langSwitch">{options}</select></label>
</div></header>
<main id="main">
{body}
</main>
<footer class="site-footer"><div class="wrap">
  <nav aria-label="{footer_legal}">
    <a href="{root}about">{footer_about}</a><a href="{root}contact">{footer_contact}</a><a href="{whatsroot}whats-new">{footer_whatsnew}</a><a href="{root}privacy">{footer_privacy}</a><a href="{root}terms">{footer_terms}</a><a href="{root}legal">{footer_legal}</a><a href="{source}">{footer_source}</a>
  </nav>
  <span class="copy">© {year} {publisher} · {footer_free} · {footer_not_affiliated}</span>
</div></footer>
</body>
</html>
"""

def home_body(l):
    t = T[l]
    e = lambda k: html.escape(t["ui"][k])
    how = "".join(f'<div><b>{i}</b><h3>{html.escape(t[f"how_{i}_t"])}</h3><p>{html.escape(t[f"how_{i}"])}</p></div>' for i in (1, 2, 3))
    faq = "".join(f"<details><summary>{html.escape(q)}</summary><p>{html.escape(a)}</p></details>" for q, a in t["faq"])
    return f"""<div class="wrap">
<section class="hero">
  <h1>{html.escape(t["h1"])}</h1>
  <p class="lead">{html.escape(t["lead"])}</p>
  <form id="go" class="go" action="{root_of(l)}" method="get" role="search">
    <input id="url" name="v" type="text" inputmode="url" enterkeyhint="go" autocomplete="off" autocapitalize="off" spellcheck="false" required
      placeholder="{html.escape(t["placeholder"])}" aria-label="{html.escape(t["placeholder"])}">
    <button class="btn primary" type="submit">{html.escape(t["go"])}</button>
  </form>
  <p class="hint">{fill(t["hint"], l)}</p>
  <div id="recent" class="recent" hidden></div>
</section>
<section id="result" class="result" hidden aria-live="off">
  <div class="video">
    <div id="player" class="player"></div>
    <h2 id="vTitle"></h2>
    <p id="vMeta" class="meta"></p>
  </div>
  <div class="panes">
    <div class="tabs" role="tablist">
      <button type="button" role="tab" id="tabSum" aria-controls="pSum" aria-selected="true">{e("tab_summary")}</button>
      <button type="button" role="tab" id="tabTr" aria-controls="pTr" aria-selected="false" tabindex="-1">{e("tab_transcript")}</button>
    </div>
    <div id="pSum" class="pane" role="tabpanel" aria-labelledby="tabSum">
      <div class="bar">
        <label class="grow">{e("summary_in")} <select id="sumLang"></select></label>
        <button type="button" class="btn" id="copySum">{e("copy")}</button>
      </div>
      <div id="sum" aria-live="polite"></div>
      <div id="sumNote" class="notes"></div>
    </div>
    <div id="pTr" class="pane" role="tabpanel" aria-labelledby="tabTr" hidden>
      <div class="bar">
        <label hidden>{e("subtitles")} <select id="track"></select></label>
        <label class="grow"><input type="checkbox" id="ts" checked> {e("timestamps")}</label>
        <button type="button" class="btn" id="copyTr">{e("copy")}</button>
        <button type="button" class="btn" id="dlTxt" title="{e("download_txt_label")}" aria-label="{e("download_txt_label")}">↓ {e("download_txt")}</button>
        <button type="button" class="btn" id="dlSrt" title="{e("download_srt_label")}" aria-label="{e("download_srt_label")}">↓ {e("download_srt")}</button>
      </div>
      <div id="tr"></div>
    </div>
  </div>
</section>
<section class="how" aria-label="{html.escape(t["h1"])}">{how}</section>
<section class="faq narrow" id="faq"><h2>{html.escape(t["faq_title"])}</h2>{faq}</section>
</div>"""

sitemap, TITLES = [], {}
for l in LANGS:
    t = T[l]
    out = PUB if l == DEFAULT else PUB / l
    out.mkdir(parents=True, exist_ok=True)
    for slug in PAGES:
        if slug == "whats-new" and l not in NEWS: continue
        p = PREFIX.get(slug)
        if slug == "whats-new":
            meta, raw = news_page(l)
            title, desc = fill(meta["title"], l), fill(meta["description"], l)
            h1 = fill(re.search(r"<h1>(.*?)</h1>", raw, re.S).group(1), l)
            body = f'<div class="wrap narrow page changes">\n{fill(raw, l)}</div>'
        else:
            title = fill(t["home_title"] if slug == "index" else t[f"{p}_title"], l)
            desc = fill(t["home_description"] if slug == "index" else t[f"{p}_description"], l)
            h1 = fill(t["h1"] if slug == "index" else t[f"{p}_h1"], l)
            body = home_body(l) if slug == "index" else f'<div class="wrap narrow page"><h1>{h1}</h1>\n{fill(t[f"{p}_body"], l)}</div>'
        only = NEWS if slug == "whats-new" else LANGS          # the languages this page exists in
        path = url_of(l, slug)
        alternates = "\n".join(f'<link rel="alternate" hreflang="{x}" href="{cfg["url"]}{url_of(x, slug)}">' for x in only) + \
                     f'\n<link rel="alternate" hreflang="x-default" href="{cfg["url"]}{url_of(DEFAULT, slug)}">' if slug != "404" else ""
        options = f'<option value="auto">{html.escape(t["language_auto"])}</option>' + \
                  "".join(f'<option value="{x}" data-href="{url_of(x, slug if x in only else "index")}"{" selected" if x == l else ""}>{html.escape(T[x]["name"])}</option>' for x in LANGS)
        scripts = ""
        if slug == "index":
            data = {"site": t["site_name"], "title": html.unescape(title), "ui": t["ui"], "langs": [[x, T[x]["name"]] for x in LANGS]}
            scripts = ('<script type="application/json" id="qs-data">' + json.dumps(data, ensure_ascii=False).replace("</", "<\\/") + "</script>\n"
                       f'<script type="module" src="/assets/app.js?v={ver}"></script>\n')
        words = {k: html.escape(v) for k, v in t.items() if isinstance(v, str) and k.startswith(("nav_", "footer_", "skip", "language"))}
        page = LAYOUT.format(lang=l, dir=t.get("dir", "ltr"), title=title, description=desc, robots='<meta name="robots" content="noindex">\n' if slug == "404" else "",
                             url=cfg["url"], path=path, alternates=alternates, ver=ver, name=html.escape(t["site_name"]), locale=t.get("locale", l), page=slug,
                             root=root_of(l), whatsroot=root_of(l if l in NEWS else DEFAULT), globe=GLOBE, options=options, body=body, publisher=html.escape(cfg["publisher"]["name"]), year=datetime.date.today().year,
                             source=html.escape(SOURCE or "/LICENSE.txt"), scripts=scripts, jsonld=jsonld(l, slug, html.unescape(title), html.unescape(desc), path, html.unescape(h1)), **words)
        page = re.sub(r'(<nav class="site-nav"[^>]*>.*?</nav>)', lambda m: m.group(1).replace(f'<a href="{path}">', f'<a href="{path}" aria-current="page">', 1), page, count=1, flags=re.S)
        (out / f"{slug}.html").write_text(page)
        if slug != "404":
            # within one language (a word such as "Contact" can be the same in two languages)
            if (l, title) in TITLES: sys.exit(f"duplicate title on {path} and {TITLES[(l, title)]}: {html.unescape(title)}")
            TITLES[(l, title)] = path
            if "application/ld+json" not in page: sys.exit(f"{path}: no JSON-LD structured data")
            sitemap.append(path)

# ---------------------------------------------------------------- site files
(PUB / "robots.txt").write_text(f"""# {cfg['url']}/robots.txt
#
# Search engines are welcome. Content signals (contentsignals.org): search=yes, ai-train=no,
# use=reference, i.e. index, excerpt and link, but no AI training and no reproduction: a
# reservation of rights under Article 4 of EU Directive 2019/790.

User-agent: *
Disallow: /api/
Disallow: /watch
Content-signal: search=yes, ai-train=no, use=reference

User-agent: GPTBot
User-agent: ClaudeBot
User-agent: Google-Extended
User-agent: CCBot
User-agent: Bytespider
User-agent: Amazonbot
User-agent: Applebot-Extended
User-agent: meta-externalagent
User-agent: PerplexityBot
Disallow: /

Sitemap: {cfg['url']}/sitemap.xml
""")
today = datetime.date.today().isoformat()
(PUB / "sitemap.xml").write_text('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    "".join(f"  <url><loc>{cfg['url']}{p}</loc><lastmod>{today}</lastmod></url>\n" for p in sitemap) + "</urlset>\n")
(PUB / "manifest.webmanifest").write_text(json.dumps({
    "name": T[DEFAULT]["site_name"], "short_name": T[DEFAULT]["site_name"], "description": cfg["description"], "start_url": "/", "scope": "/",
    "display": "standalone", "background_color": "#ffffff", "theme_color": "#1e8ef0",
    "icons": [{"src": "/icon.png", "sizes": "512x512", "type": "image/png", "purpose": "any"}, {"src": "/assets/favicon.svg", "sizes": "any", "type": "image/svg+xml"}],
}, indent=1))

# Security headers on every static file (the Worker sets its own on /api/*). The pages run only the
# site's own scripts; they reach only the site itself (connect-src 'self'), YouTube's image server for
# thumbnails and the privacy-enhanced YouTube player in a frame.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://i.ytimg.com; font-src 'self'; media-src 'none'; "
       "connect-src 'self'; frame-src https://www.youtube-nocookie.com; worker-src 'none'; manifest-src 'self'; object-src 'none'; base-uri 'none'; "
       "form-action 'self'; frame-ancestors 'none'")
rules = [f"""/*
  Content-Security-Policy: {CSP}
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Strict-Transport-Security: max-age=63072000; includeSubDomains
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), interest-cohort=(), browsing-topics=()
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Resource-Policy: same-origin
  X-Permitted-Cross-Domain-Policies: none
""",
    "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n",
    "/.well-known/*\n  Content-Type: text/plain; charset=utf-8\n  X-Robots-Tag: noindex\n",
    # the workers.dev address is never indexed (only the domain is), lessons from Quicktou.ch's Search Console
    "https://:worker.:account.workers.dev/*\n  X-Robots-Tag: noindex\n",
    "/LICENSE.txt\n  X-Robots-Tag: noindex\n"]
(PUB / "_headers").write_text("# Generated by tools/build_site.py\n" + "\n".join(rules))
for line in (PUB / "_headers").read_text().splitlines():
    if len(line) > 2000: sys.exit("Cloudflare ignores _headers lines over 2000 characters: " + line[:60])
wk = PUB / ".well-known"; wk.mkdir()
expires = (datetime.date.today() + datetime.timedelta(days=330)).isoformat() + "T00:00:00Z"
(wk / "security.txt").write_text(f"Contact: mailto:{cfg['publisher']['email']}\n" + (f"Contact: {SOURCE}/security/advisories/new\n" if SOURCE else "") +
    f"Expires: {expires}\nPreferred-Languages: en, fr\nCanonical: {cfg['url']}/.well-known/security.txt\n")
n = sum(1 for p in PUB.rglob("*") if p.is_file())
print(f"site built in {PUB} ({n} files, languages: {', '.join(LANGS)}) for {cfg['url']}")
