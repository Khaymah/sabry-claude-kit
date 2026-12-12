#!/usr/bin/env python3
import argparse
import json
import re
import sys
from html import escape

HEX = re.compile(r"^#?([0-9a-fA-F]{6})$")
DARK_TEXT = "#111111"
LIGHT_TEXT = "#FFFFFF"


def parse_hex(value):
    m = HEX.match(value.strip())
    if not m:
        raise ValueError(f"not a 6-digit hex colour: {value!r}")
    return "#" + m.group(1).upper()


def rgb(hex_value):
    h = hex_value.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def to_hex(channels):
    return "#" + "".join(f"{max(0, min(255, round(c))):02X}" for c in channels)


def luminance(hex_value):
    def lin(c):
        c = c / 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (lin(c) for c in rgb(hex_value))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a, b):
    la, lb = sorted((luminance(a), luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def on_color(background):
    return max((DARK_TEXT, LIGHT_TEXT), key=lambda t: contrast(t, background))


def mix(a, b, weight):
    return to_hex(x * (1 - weight) + y * weight for x, y in zip(rgb(a), rgb(b)))


def evaluate(p60, p30, p10):
    fg60, fg30, fg10 = on_color(p60), on_color(p30), on_color(p10)
    hard = [
        ("Body text on 60", fg60, p60, 4.5),
        ("Body text on 30", fg30, p30, 4.5),
        ("CTA label on 10", fg10, p10, 4.5),
    ]
    rows = []
    for name, fg, bg, need in hard:
        ratio = contrast(fg, bg)
        rows.append({"kind": "required", "check": name, "fg": fg, "bg": bg, "ratio": round(ratio, 2), "need": need,
                     "pass": ratio >= need})
    for name, bg in (("10 pops on 60", p60), ("10 pops on 30", p30)):
        ratio = contrast(p10, bg)
        rows.append({"kind": "placement", "check": name, "fg": p10, "bg": bg, "ratio": round(ratio, 2), "need": 3.0,
                     "pass": ratio >= 3.0})
    sep = contrast(p30, p60)
    rows.append({"kind": "required", "check": "30 separates from 60", "fg": p30, "bg": p60, "ratio": round(sep, 2),
                 "need": 1.5, "pass": sep >= 1.5})
    for name, bg in (("10 as text on 60", p60), ("10 as text on 30", p30)):
        ratio = contrast(p10, bg)
        rows.append({"kind": "advisory", "check": name, "fg": p10, "bg": bg, "ratio": round(ratio, 2), "need": 4.5,
                     "pass": ratio >= 4.5})
    if not any(r["pass"] for r in rows if r["kind"] == "placement"):
        rows.append({"kind": "required", "check": "10 pops on at least one surface", "fg": p10, "bg": "-",
                     "ratio": 0, "need": 3.0, "pass": False})
    return rows


def status(r):
    if r["pass"]:
        return "PASS" if r["kind"] == "required" else ("USE" if r["kind"] == "placement" else "OK")
    return {"required": "FAIL", "placement": "AVOID", "advisory": "NO-TEXT"}[r["kind"]]


def tokens(p60, p30, p10):
    fg = on_color(p60)
    return {
        "surface": p60,
        "surface-raised": mix(p60, fg, 0.05),
        "fg": fg,
        "muted": mix(fg, p60, 0.4),
        "border": mix(p60, fg, 0.14),
        "secondary": p30,
        "secondary-fg": on_color(p30),
        "primary": p10,
        "primary-fg": on_color(p10),
        "ring": p10,
        "highlight": highlight(p60, p30, p10, fg),
    }


def highlight(p60, p30, p10, fg):
    for candidate in (p10, p30):
        if contrast(candidate, p60) >= 3.0:
            return candidate
    return fg


def css(t, selector=":root"):
    lines = [f"{selector} {{"] + [f"  --{k}: {v};" for k, v in t.items()] + ["}", "", "@theme inline {"]
    lines += [f"  --color-{k}: var(--{k});" for k in t] + ["}"]
    return "\n".join(lines) + "\n"


def preview(t, rows, name, template_path):
    with open(template_path, encoding="utf-8") as fh:
        html = fh.read()
    table = "".join(
        f"<tr><td>{escape(r['check'])}</td><td>{r['ratio']}:1</td><td>{r['need']}:1</td>"
        f"<td>{status(r)}</td></tr>" for r in rows)
    values = dict(t, name=escape(name), checks=table)
    return re.sub(r"\{\{([a-z-]+)\}\}", lambda m: values.get(m.group(1), m.group(0)), html)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Check a 60/30/10 palette and emit tokens.")
    ap.add_argument("p60")
    ap.add_argument("p30")
    ap.add_argument("p10")
    ap.add_argument("--name", default="Palette")
    ap.add_argument("--css")
    ap.add_argument("--preview")
    ap.add_argument("--template")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    try:
        p60, p30, p10 = parse_hex(a.p60), parse_hex(a.p30), parse_hex(a.p10)
    except ValueError as e:
        print(e, file=sys.stderr)
        return 2
    rows = evaluate(p60, p30, p10)
    t = tokens(p60, p30, p10)
    if a.css:
        with open(a.css, "w", encoding="utf-8") as fh:
            fh.write(css(t))
    if a.preview:
        if not a.template:
            print("--preview needs --template", file=sys.stderr)
            return 2
        with open(a.preview, "w", encoding="utf-8") as fh:
            fh.write(preview(t, rows, a.name, a.template))
    if a.json:
        print(json.dumps({"tokens": t, "checks": rows}, ensure_ascii=False, indent=2))
    else:
        for r in rows:
            print(f"{status(r):8} {r['ratio']:>5}:1 (need {r['need']}) {r['check']}  {r['fg']} on {r['bg']}")
    return 0 if all(r["pass"] for r in rows if r["kind"] == "required") else 1


if __name__ == "__main__":
    sys.exit(main())
