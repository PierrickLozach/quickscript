"""Check the translations in site/i18n against en.json: same keys, same {{placeholders}} and {variables},
same HTML tags, same number of FAQ entries, nothing left empty.
Usage: python3 tools/check_i18n.py [lang ...]"""
import json, pathlib, re, sys
from collections import Counter

ROOT = pathlib.Path(__file__).resolve().parent.parent
I18N = ROOT / "site" / "i18n"

def flat(d, p=""):
    out = {}
    if isinstance(d, dict):
        for k, v in d.items(): out.update(flat(v, p + k + "."))
    elif isinstance(d, list):
        for i, v in enumerate(d): out.update(flat(v, p + str(i) + "."))
    else: out[p[:-1]] = d
    return out

PH = re.compile(r"\{\{[a-z.]+\}\}|\{[a-z]+\}")
TAG = re.compile(r"</?([a-z0-9]+)[^>]*>")
HREF = re.compile(r'href="([^"]+)"')

def problems(en, other):
    a, b, out = flat(en), flat(other), []
    for k in a:
        if k not in b: out.append(f"missing {k}"); continue
        va, vb = str(a[k]), str(b[k])
        if va.strip() and not vb.strip(): out.append(f"empty {k}")
        if Counter(PH.findall(va)) != Counter(PH.findall(vb)): out.append(f"placeholders differ in {k}: {PH.findall(vb)}")
        ta, tb = Counter(TAG.findall(va)), Counter(TAG.findall(vb))
        extra_ok = k.endswith(("privacy_body", "terms_body", "legal_body"))       # the "French version prevails" paragraph
        if ta != tb and not (extra_ok and all(tb[t] - ta.get(t, 0) in (0, 1, 2) for t in tb) and not (ta - tb)): out.append(f"HTML tags differ in {k}")
        if Counter(HREF.findall(va)) != Counter(HREF.findall(vb)): out.append(f"links differ in {k}")
    for k in b:
        if k not in a: out.append(f"unknown key {k}")
    if other.get("site_name") != "Quickscri.pt": out.append("site_name changed")
    return out

if __name__ == "__main__":
    en = json.loads((I18N / "en.json").read_text())
    langs = sys.argv[1:] or sorted(p.stem for p in I18N.glob("*.json") if p.stem != "en")
    bad = 0
    for l in langs:
        p = problems(en, json.loads((I18N / f"{l}.json").read_text()))
        bad += bool(p)
        print(f"{l}: " + ("ok" if not p else "; ".join(p)))
    print(f"{len(langs) - bad}/{len(langs)} translations complete")
    sys.exit(1 if bad else 0)
