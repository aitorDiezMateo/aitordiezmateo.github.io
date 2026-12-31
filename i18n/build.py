"""Write es/index.html and eu/index.html from index.html (the English source) and i18n/<language>.json.

Run it after every text change:  python i18n/build.py
It stops, listing them, if a text has no translation or a translation is no longer used.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://aitordiez.com/"
LOCALES = {"es": "es_ES", "eu": "eu_ES"}


def build(language):
    page = (ROOT / "index.html").read_text(encoding="utf-8")
    words = json.loads((ROOT / "i18n" / f"{language}.json").read_text(encoding="utf-8"))
    table, keep = words["translate"], set(words["keep"])
    used, missing = set(), []

    # Set the parts that are not prose aside so the text pass leaves them alone
    aside = []

    def put_aside(text):
        aside.append(text)
        return f"\0{len(aside) - 1}\0"

    for english, local in [
        ('<html lang="en"', f'<html lang="{language}"'),
        (f'<link rel="canonical" href="{SITE}">', f'<link rel="canonical" href="{SITE}{language}/">'),
        (f'<meta property="og:url" content="{SITE}">', f'<meta property="og:url" content="{SITE}{language}/">'),
        ('<meta property="og:locale" content="en_US">', f'<meta property="og:locale" content="{LOCALES[language]}">'),
        ('content="width=device-width, initial-scale=1"', 'content="width=device-width, initial-scale=1"'),
    ]:
        if page.count(english) != 1:
            sys.exit(f"Expected exactly once in index.html: {english}")
        page = page.replace(english, put_aside(local))
    page = re.sub(r"<script.*?</script>", lambda m: put_aside(m[0]), page, flags=re.S)

    def switch(match):
        link = match[0].replace(' aria-current="true"', "")
        return put_aside(link.replace(">", ' aria-current="true">', 1) if match[1] == language else link)

    page = re.sub(r'<a [^>]*hreflang="(\w+)"[^>]*>\w+</a>', switch, page)

    def text(match):
        before, english, after = re.fullmatch(r"(\s*)(.*?)(\s*)", match[0], re.S).groups()
        if english in table:
            used.add(english)
            return before + table[english] + after
        if english in keep:
            used.add(english)
        elif re.search(r"[^\W\d_]", english):
            missing.append(english)
        return match[0]

    def attribute(match):
        if match[2] in table:
            used.add(match[2])
            return f'{match[1]}="{table[match[2]]}"'
        # Only prose needs a translation, not values such as "website" or "#e8ecee"
        if " " in match[2] and match[2] not in keep:
            missing.append(match[2])
        return match[0]

    page = re.sub(r"(?<=>)[^<>\0]+(?=<)", text, page)
    page = re.sub(r'\b(content|alt|aria-label|href|data-[a-z-]+)="([^"]+)"', attribute, page)
    page = re.sub(r"\0(\d+)\0", lambda m: aside[int(m[1])], page)

    unused = [english for english in [*table, *keep] if english not in used]
    if missing or unused:
        sys.exit("\n".join([*(f"{language}: no translation: {m}" for m in missing), *(f"{language}: not in index.html: {u}" for u in unused)]))

    out = ROOT / language / "index.html"
    out.parent.mkdir(exist_ok=True)
    notice = f"<!-- Written by i18n/build.py: edit index.html and i18n/{language}.json instead -->\n"
    out.write_text(page.replace("<head>\n", "<head>\n  " + notice, 1), encoding="utf-8", newline="\n")
    print(f"{language}/index.html: {len(used & set(table))} texts translated")


for language in LOCALES:
    build(language)
