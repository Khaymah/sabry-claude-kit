#!/usr/bin/env python3
"""
Renders one project document (Markdown written from the kit-project templates) into a PDF for
the client, in the look of the owner's offers.

    render.py <document.md> [--section "<heading>"]... [--skip "<heading>"]... [--sign "<heading>"]...
              [--title "<text>"] [--identity KEY] [--dir auto|rtl|ltr] [--date YYYY-MM-DD] [--out DIR]
              [--html-only] [--check]

--section keeps the title and only the named `##` sections; --skip leaves sections out; both
repeat, and a wrong name lists the headings. --sign names the section the client fills by hand:
a `TBD` left there prints as a blank line. --title replaces the document's own title, for a
copy that holds one part of it. Anywhere else nothing is produced while the chosen
part is empty, holds a `TBD`, or still carries a template note. All text is escaped: Markdown
outside what the templates use (headings, lists, tables, quotes, code blocks, `code`, **bold**)
comes out as plain text.

The PDF goes to a `pdf` folder beside the document unless --out names another. A file already
at the target is removed first, so a failed run never leaves an old copy looking new.

Finding the browser, printing, the fonts, the stylesheet and the sender identities come from the
quote skill (`../quote/render.py`), so every client document looks the same.
"""
import argparse
import datetime
import html
import importlib.util
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(HERE)), "hooks"))
import kit_plans
import kit_project

HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
ITEM = re.compile(r"^(\s*)(?:[-*+]|(\d{1,4})[.)])\s+(.*)$")
BOX = re.compile(r"^\[([ xX])\]\s+(.*)$")
RULE = re.compile(r"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$")
DIVIDER = re.compile(r"^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$")
TAG = re.compile(r"\((?:Standard\+|Advanced|Minimum only|client|product)\)$")
FIELD = re.compile(r"(?<![A-Za-z])TBD(?![A-Za-z])(?:\s{0,3}\([^)]{0,200}\))?")
ARABIC = re.compile(r"[\u0600-\u06FF\u0750-\u077F]")
LATIN = re.compile(r"[A-Za-z]")
CODE = re.compile(r"(`[^`]+`)")
NUMBERS = re.compile(r"\+\d+(?:[ -]\d+)+|\d+(?:-\d+){2,}")
BLANK = "\ue000"
MAX_SHOWN = 10


class DocError(Exception):
    pass


def quote():
    spec = importlib.util.spec_from_file_location("quote_render", os.path.join(HERE, "..", "quote", "render.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def heading(line):
    m = HEADING.match(line)
    if not m:
        return 0, ""
    text = m.group(2).strip()
    bare = text.rstrip("#")
    if bare != text and (not bare or bare[-1].isspace()):
        text = bare.rstrip()
    return len(m.group(1)), text


def untagged(name):
    return TAG.sub("", name.strip()).rstrip()


def spans(lines, wanted):
    """(start, end) of each named `##` section, in document order."""
    if not wanted:
        return []
    visible = kit_plans.open_lines(lines)
    marks = [(i, *heading(lines[i])) for i in visible if heading(lines[i])[0] in (1, 2)]
    names = [text for _, level, text in marks if level == 2]
    known, keys = [untagged(n).casefold() for n in names], [untagged(w).casefold() for w in wanted]
    missing = [w for w, k in zip(wanted, keys) if k not in known]
    if missing:
        raise DocError("no section named " + ", ".join(f'"{m}"' for m in missing) + ". The document has:\n"
                       + "\n".join(f"  - {n}" for n in names))
    return [(start, marks[n + 1][0] if n + 1 < len(marks) else len(lines))
            for n, (start, level, text) in enumerate(marks) if level == 2 and untagged(text).casefold() in keys]


def to_sign(lines, wanted):
    """The lines, with every `TBD` of the named sections turned into a blank to fill by hand."""
    visible, out = set(kit_plans.open_lines(lines)), list(lines)
    for start, end in spans(lines, wanted):
        for i in range(start + 1, end):
            if i in visible:
                out[i] = FIELD.sub(BLANK, out[i])
    return out


def select(lines, wanted, skipped):
    """The title and the lines to render: the whole document or the named sections, minus the skipped."""
    visible = kit_plans.open_lines(lines)
    first = next((i for i in visible if heading(lines[i])[0] == 1), None)
    drop = {first} | {i for start, end in spans(lines, skipped) for i in range(start, end)}
    keep = [i for start, end in spans(lines, wanted) for i in range(start, end)] if wanted else range(len(lines))
    return (heading(lines[first])[1] if first is not None else ""), [lines[i] for i in keep if i not in drop]


def gap(line):
    return kit_project.TBD.search(re.sub(r"[*_`]", "", line))


def problems(title, lines):
    found = [f"  TBD: # {title[:120]}"] if gap(title) else []
    for i in kit_plans.open_lines(lines):
        if gap(lines[i]):
            found.append(f"  TBD: {lines[i].strip()[:120]}")
        elif kit_project.NOTE.match(lines[i].strip()):
            found.append(f"  template note: {lines[i].strip()[:120]}")
    if not any(line.strip() for line in lines):
        found.append("  the chosen part is empty")
    return found


def direction(lines, forced):
    if forced in ("rtl", "ltr"):
        return forced
    text = "\n".join(lines)
    arabic = len(ARABIC.findall(text))
    return "rtl" if arabic and arabic * 3 >= len(LATIN.findall(text)) else "ltr"


def inline(text, base):
    """Escaped text with `code` and **bold**. A part in the other script keeps its own direction, and
    so does a date or a phone number: after Arabic letters its hyphenated parts print in reverse order."""
    own = "rtl" if ARABIC.search(text) else "ltr"
    parts = []
    for piece in CODE.split(html.escape(text, quote=True)):
        if CODE.fullmatch(piece):
            parts.append(f'<code dir="ltr">{piece[1:-1]}</code>')
        else:
            bold = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", piece)
            parts.append(NUMBERS.sub(r'<span dir="ltr">\g<0></span>', bold) if own == "rtl" else bold)
    body = "".join(parts).replace(BLANK, '<span class="blank"></span>')
    return body if own == base or not text.strip() else f'<span dir="{own}">{body}</span>'


def cells(line):
    row = line.strip()
    row = row[1:] if row.startswith("|") else row
    row = row[:-1] if row.endswith("|") and not row.endswith("\\|") else row
    return [c.strip().replace("\\|", "|") for c in re.split(r"(?<!\\)\|", row)]


def table(rows, base):
    head = cells(rows[0]) if len(rows) > 1 and DIVIDER.match(rows[1].strip()) else None
    body = [cells(r) for r in (rows[2:] if head else rows)]
    out = ['<table class="grid">']
    if head:
        out.append("<thead><tr>" + "".join(f"<th>{inline(c, base)}</th>" for c in head) + "</tr></thead>")
    out.append("<tbody>" + "".join("<tr>" + "".join(f"<td>{inline(c, base)}</td>" for c in row) + "</tr>"
                                   for row in body) + "</tbody></table>")
    return "".join(out)


def listing(items, base):
    depths = sorted({indent for indent, _, _ in items})
    out, kind = [], None
    for indent, number, text in items:
        tag = "ol" if number else "ul"
        if tag != kind:
            out.append(f"</{kind}>" if kind else "")
            out.append(f"<{tag}>")
            kind = tag
        box = BOX.match(text)
        mark = ("☑ " if box.group(1).strip() else "☐ ") if box else ""
        attrs = (f' value="{int(number)}"' if number else "") + (' class="box"' if box else "")
        depth = depths.index(indent)
        attrs += f' style="margin-inline-start: {depth * 18}px"' if depth else ""
        out.append(f"<li{attrs}>{mark}{inline(box.group(2) if box else text, base)}</li>")
    out.append(f"</{kind}>")
    return "".join(out)


def fence_end(lines, i):
    mark = kit_plans.FENCE.match(lines[i]).group(1)
    return next((j for j in range(i + 1, len(lines))
                 if lines[j].strip().startswith(mark) and not lines[j].strip().strip(mark[0])), len(lines))


def blocks(lines, base):
    visible, out, i = set(kit_plans.open_lines(lines)), [], 0
    while i < len(lines):
        line = lines[i]
        if i not in visible:
            end = fence_end(lines, i)
            out.append('<pre dir="ltr">' + html.escape("\n".join(lines[i + 1:end])) + "</pre>")
            i = end + 1
            continue
        level, text = heading(line)
        if not line.strip():
            i += 1
        elif level:
            tag, cls = {1: ("h2", "section"), 2: ("h2", "section"), 3: ("h3", "group")}.get(level, ("h4", "minor"))
            out.append(f'<{tag} class="{cls}">{inline(untagged(text), base)}</{tag}>')
            i += 1
        elif RULE.match(line):
            out.append("<hr>")
            i += 1
        elif line.lstrip().startswith("|"):
            end = i
            while end < len(lines) and end in visible and lines[end].lstrip().startswith("|"):
                end += 1
            out.append(table(lines[i:end], base))
            i = end
        elif ITEM.match(line):
            items = []
            while i < len(lines) and i in visible and lines[i].strip() and not heading(lines[i])[0]:
                m = ITEM.match(lines[i])
                if m:
                    items.append([len(m.group(1).expandtabs(4)), m.group(2), m.group(3)])
                elif lines[i].startswith((" ", "\t")):
                    items[-1][2] += " " + lines[i].strip()
                else:
                    break
                i += 1
            out.append(listing(items, base))
        else:
            quoted = line.lstrip().startswith(">")
            part = []
            while (i < len(lines) and i in visible and lines[i].strip() and not heading(lines[i])[0]
                   and not ITEM.match(lines[i]) and not lines[i].lstrip().startswith("|") and not RULE.match(lines[i])
                   and lines[i].lstrip().startswith(">") == quoted):
                part.append(lines[i].lstrip()[1:].strip() if quoted else lines[i].strip())
                i += 1
            body = f"<p>{inline(' '.join(part), base)}</p>"
            out.append(f'<div class="note">{body}</div>' if quoted else body)
    return "".join(out)


def identity(q, key):
    known = q.load_identities()
    if key:
        if key not in known:
            raise DocError(f'no identity "{key}" on file. Known: ' + (", ".join(sorted(known)) or "none"))
        return known[key]
    return next(iter(known.values())) if len(known) == 1 else {}


def css_text(value):
    return re.sub(r'[\\"\r\n{}<>]', " ", str(value or ""))[:90].strip()


def build_html(q, title, body, base, ident, date):
    with open(os.path.join(q.ASSETS, "quote.css"), encoding="utf-8") as fh:
        css = fh.read()
    with open(os.path.join(HERE, "assets", "document.css"), encoding="utf-8") as fh:
        css += fh.read()
    fonts = "file://" + os.path.join(q.ASSETS, "fonts").replace("\\", "/")
    if not fonts.startswith("file:///"):
        fonts = fonts.replace("file://", "file:///")
    name = str(ident.get("name") or "")
    footer = css_text(" — ".join(p for p in (name, title) if p))
    css = css.replace("{fonts}", fonts).replace("{footer}", footer)
    when = f"التاريخ: {q.arabic_date(date)}" if base == "rtl" else f"Date: {date}"
    head = ""
    if name:
        head = (f'<header class="letterhead"><div><div class="brand-name">{html.escape(name)}</div>'
                f'<div class="brand-tag">{html.escape(str(ident.get("tagline") or ""))}</div></div>'
                f'<div class="meta"><div>{html.escape(when)}</div></div></header>')
    lang = "ar" if base == "rtl" else "en"
    stamp = "" if name else f'<div class="caption">{html.escape(when)}</div>'
    return (f'<!doctype html><html lang="{lang}" dir="{base}"><head><meta charset="utf-8">'
            f"<title>{html.escape(title)}</title><style>{css}</style></head><body class=\"{base}\">{head}"
            f'<h1 class="part">{inline(title, base)}</h1>{stamp}{body}</body></html>')


def file_name(path, wanted):
    stem = os.path.splitext(os.path.basename(path))[0]
    if not wanted:
        return stem
    extra = re.sub(r"[^A-Za-z0-9]+", "-", wanted[0]).strip("-").lower()[:40]
    return f"{stem}-{extra or 'part'}"


def clear(path):
    if os.path.lexists(path):
        os.remove(path)


def render(args):
    lines = kit_project.read_lines(args.document)
    if lines is None:
        raise DocError(f"cannot read {args.document} (missing, not a file, or larger than 512 KB)")
    lines = [line.replace(BLANK, "").replace("\ufeff", "") for line in lines]
    title, chosen = select(to_sign(lines, args.sign), args.section, args.skip)
    title = kit_project.one_line(args.title) if args.title else title
    found = problems(title, chosen)
    if found:
        more = f"\n  … and {len(found) - MAX_SHOWN} more" if len(found) > MAX_SHOWN else ""
        raise DocError("the client copy needs a finished document:\n" + "\n".join(found[:MAX_SHOWN]) + more)
    if not title:
        raise DocError("the document has no `# ` title line")
    q = quote()
    ident = identity(q, args.identity)
    date = datetime.date.fromisoformat(args.date) if args.date else datetime.date.today()
    base = direction(chosen, args.dir)
    summary = {"title": title, "direction": base, "sections": args.section or "all", "skipped": args.skip,
               "to_sign": args.sign, "identity": ident.get("name") or None}
    if args.check:
        return summary
    out_dir = args.out or os.path.join(os.path.dirname(os.path.abspath(args.document)), "pdf")
    os.makedirs(out_dir, exist_ok=True)
    target = os.path.join(out_dir, file_name(args.document, args.section))
    clear(target + ".html")
    clear(target + ".pdf")
    with open(target + ".html", "w", encoding="utf-8") as fh:
        fh.write(build_html(q, title, blocks(chosen, base), base, ident, date.isoformat()))
    if args.html_only:
        summary["html"] = target + ".html"
        return summary
    try:
        q.print_pdf(target + ".html", target + ".pdf")
    except q.OfferError as error:
        raise DocError(str(error))
    os.remove(target + ".html")
    summary["pdf"] = target + ".pdf"
    return summary


def main():
    parser = argparse.ArgumentParser(prog="render.py", description="A client copy of one project document.")
    parser.add_argument("document")
    parser.add_argument("--section", action="append", default=[])
    parser.add_argument("--skip", action="append", default=[])
    parser.add_argument("--sign", action="append", default=[])
    parser.add_argument("--title", default=None)
    parser.add_argument("--identity", default=None)
    parser.add_argument("--dir", default="auto", choices=("auto", "rtl", "ltr"))
    parser.add_argument("--date", default=None)
    parser.add_argument("--out", default=None)
    parser.add_argument("--html-only", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps(render(args), indent=2, ensure_ascii=False))
        return 0
    except DocError as error:
        print(f"document: not rendered:\n{error}", file=sys.stderr)
        return 2
    except (OSError, ValueError) as error:
        print(f"document: {type(error).__name__}: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
