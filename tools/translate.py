"""Translate site/i18n/en.json into the other languages with Claude on Amazon Bedrock (AWS CLI, profile
default). Keeps keys, {{placeholders}}, {t}-style variables, HTML tags, URLs and the brand as they are,
then checks the result with tools/check_i18n.py's rules.
Usage: python3 tools/translate.py fr es ...   (no argument: every language of site.json missing a file)
       QS_FORCE=1 to redo existing files."""
import json, os, pathlib, subprocess, sys, tempfile, concurrent.futures as cf
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from check_i18n import problems

ROOT = pathlib.Path(__file__).resolve().parent.parent
I18N = ROOT / "site" / "i18n"
MODEL, REGION = os.environ.get("QS_MODEL", "eu.anthropic.claude-sonnet-5"), os.environ.get("QS_REGION", "eu-west-3")
NAMES = {"fr": ("French", "Français", "fr_FR", "ltr"), "es": ("Spanish", "Español", "es_ES", "ltr"), "pt": ("Portuguese (Brazil and Portugal neutral)", "Português", "pt_BR", "ltr"),
         "de": ("German", "Deutsch", "de_DE", "ltr"), "nl": ("Dutch", "Nederlands", "nl_NL", "ltr"), "it": ("Italian", "Italiano", "it_IT", "ltr"),
         "pl": ("Polish", "Polski", "pl_PL", "ltr"), "ar": ("Arabic (Modern Standard)", "العربية", "ar_AR", "rtl"), "he": ("Hebrew", "עברית", "he_IL", "rtl"),
         "zh": ("Simplified Chinese", "简体中文", "zh_CN", "ltr"), "ja": ("Japanese", "日本語", "ja_JP", "ltr")}

RULES = """Translate the values of this JSON file, the texts of a website, from English into {lang}.
Rules:
- Output only the translated JSON object, nothing before or after, no code fence.
- Keep every key, the structure and the order exactly. Translate values only.
- Keep exactly as they are: {{{{placeholders}}}} such as {{{{name}}}} or {{{{publisher.email}}}}, variables such as {{t}}, HTML tags and attributes, URLs, e-mail addresses, the brand "Quickscri.pt", "Quicktou.ch", "YouTube", "Google", "Cloudflare", "Workers AI", "Gemma", "TXT", "SRT", "GDPR"/"CNIL" names, the code examples inside <code>.
- "site_name" stays "Quickscri.pt" (when present). Set "name" to "{native}", "locale" to "{locale}", "dir" to "{dir}" (when present).
- Natural, plain, friendly wording a native speaker would use on a modern website; short UI labels stay short (buttons, tabs). Use the usual local terms (e.g. the local word for subtitles, transcript, timestamp).
- In the bodies of the privacy, terms and legal pages, keep the meaning precise. {extra}
- "home_title" must contain the words people search for in {lang} for "YouTube transcript" and "AI summary".
"""

KEYS = []          # --keys a,ui.b: translate only these texts and merge them into the existing files

def pick(d, keys):
    out = {}
    for k in keys:
        a, _, b = k.partition(".")
        if b: out.setdefault(a, {})[b] = d[a][b]
        else: out[a] = d[a]
    return out

def merge(dst, src):
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict): merge(dst[k], v)
        else: dst[k] = v

def translate(l):
    full_en = json.loads((I18N / "en.json").read_text())
    en = json.dumps(pick(full_en, KEYS), ensure_ascii=False, indent=1) if KEYS else (I18N / "en.json").read_text()
    lang, native, locale, d = NAMES[l]
    extra = ("At the end of privacy_body, terms_body and legal_body, add one last paragraph <p><em>…</em></p> saying: "
             "\"This page is a translation; in case of difference, the French version prevails.\" (translated).") if l != "fr" else \
            "Use French legal vocabulary (mentions légales, éditeur, hébergeur, RGPD, CNIL, loi n° 2004-575 du 21 juin 2004 pour la confiance dans l'économie numérique, article 6). Use \"vous\"."
    prompt = RULES.format(lang=lang, native=native, locale=locale, dir=d, extra=extra) + "\n" + en
    req = {"modelId": MODEL, "messages": [{"role": "user", "content": [{"text": prompt}]}], "inferenceConfig": {"maxTokens": 16000}}
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f: json.dump(req, f)
    for attempt in range(3):
        r = subprocess.run(["aws", "bedrock-runtime", "converse", "--region", REGION, "--cli-input-json", f"file://{f.name}", "--cli-read-timeout", "600"],
                           capture_output=True, text=True)
        if r.returncode: err = r.stderr[-300:]; continue
        text = "".join(c.get("text", "") for c in json.loads(r.stdout)["output"]["message"]["content"]).strip()
        text = text[text.index("{"): text.rindex("}") + 1]
        try: data = json.loads(text)
        except Exception as e: err = f"bad JSON: {e}"; continue
        if KEYS:
            cur = json.loads((I18N / f"{l}.json").read_text())
            merge(cur, pick(data, KEYS) if all(k.partition(".")[0] in data for k in KEYS) else data)
            data = cur
        p = problems(full_en, data)
        if p: err = "; ".join(p[:5]); continue
        (I18N / f"{l}.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        return f"{l}: ok"
    return f"{l}: FAILED {err}"

if __name__ == "__main__":
    cfg = json.loads((ROOT / "site" / "site.json").read_text())
    args = sys.argv[1:]
    if args[:1] == ["--keys"]: KEYS[:] = [k for k in args[1].split(",") if k]; args = args[2:]
    todo = args or [l for l in cfg["languages"] if l != "en" and (KEYS or os.environ.get("QS_FORCE") or not (I18N / f"{l}.json").exists())]
    with cf.ThreadPoolExecutor(6) as ex:
        for res in ex.map(translate, todo): print(res, flush=True)
