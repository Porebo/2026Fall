#!/usr/bin/env python3
"""Build the site-wide search index used by search.html.

Run from anywhere:  python scripts/build-search-index.py

Writes scripts/search-index.js, which defines window.SEARCH_INDEX as an array of
records. It is a .js file (not JSON) so search.html also works when the site is
opened through file:// without a web server.

Indexed sources
  - HTML pages under classes/ (one record per heading section, deep-linked)
  - Vocabulary entries (<dl class="vocabulary-entries"> dt/dd pairs), one record per term
  - Zoom transcripts classes/<class>/archive/recordings/<date>/*.transcript.vtt,
    chunked into ~1-minute segments and linked to the dated lecture page
  - Lecture slide PDFs (classes/<class>/Lecture Slides/*.pdf), one record per page,
    only if pdftotext is on PATH

Excluded: archive/raw, templates, classes/Books (large textbook copies),
classes/master-thesis/jarvis, and anything git ignores.

Record fields (short keys keep the file small):
  t  type: "note" | "vocab" | "transcript" | "slides"
  c  class slug (e.g. "principles-of-iq")
  p  page title
  h  section heading / term / timestamp label
  u  URL relative to the site root (with #anchor or #page=N)
  x  searchable body text
  a  optional alternate link (e.g. the raw .vtt file for transcripts)
"""

import html
import json
import os
import re
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from urllib.parse import quote

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "scripts", "search-index.js")

EXCLUDE_DIRS = [
    "classes/Books",
    "classes/master-thesis/jarvis",
    "templates",
]
EXCLUDE_PARTS = {"raw", "node_modules", ".git"}

CLASS_NAMES = {
    "graduate-project": "Graduate Project",
    "principles-of-iq": "Principles of IQ",
    "research-methods": "Research Methods",
    "master-thesis": "Master Thesis",
}

SKIP_TAGS = {"script", "style", "noscript", "svg", "nav", "template", "button", "select", "textarea"}
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
BLOCK_TAGS = {"p", "div", "section", "article", "li", "ul", "ol", "dl", "dt", "dd", "tr", "td", "th",
              "table", "header", "footer", "main", "pre", "blockquote", "figure", "figcaption",
              "details", "summary", "br", "h1", "h2", "h3", "h4", "h5", "h6"}
HEADINGS = {"h1", "h2", "h3", "h4"}
MAX_SECTION_CHARS = 6000


def slugify(text):
    """Must match slugify() in scripts/site-nav.js."""
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def norm(text):
    return re.sub(r"\s+", " ", text).strip()


def rel(path):
    return os.path.relpath(path, ROOT).replace(os.sep, "/")


def url_for(relpath):
    return quote(relpath, safe="/-_.~()")


def class_of(relpath):
    parts = relpath.split("/")
    return parts[1] if len(parts) > 2 and parts[0] == "classes" else ""


def git_ignored(paths):
    if not paths:
        return set()
    try:
        result = subprocess.run(["git", "check-ignore", "--stdin"], cwd=ROOT, input="\n".join(paths),
                                capture_output=True, text=True, encoding="utf-8")
        return set(line.strip() for line in result.stdout.splitlines() if line.strip())
    except OSError:
        return set()


def excluded(relpath):
    if any(relpath == d or relpath.startswith(d + "/") for d in EXCLUDE_DIRS):
        return True
    return any(part in EXCLUDE_PARTS for part in relpath.split("/")[:-1])


def collect(predicate):
    found = []
    for dirpath, dirnames, filenames in os.walk(os.path.join(ROOT, "classes")):
        dirnames[:] = [d for d in dirnames if not excluded(rel(os.path.join(dirpath, d)) + "/x")]
        for name in filenames:
            path = os.path.join(dirpath, name)
            r = rel(path)
            if predicate(r) and not excluded(r):
                found.append(r)
    ignored = git_ignored(found)
    return sorted(r for r in found if r not in ignored)


class PageParser(HTMLParser):
    """Splits a page into heading sections and vocabulary terms."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.h1 = ""
        self.sections = []          # dicts: heading, anchor, text(list)
        self.terms = []             # dicts: term, anchor, text(list)
        self.stack = []             # (tag, id, skipping, is_vocab_dl)
        self.skip_depth = 0
        self.in_title = False
        self.heading = None         # (tag, id, [text])
        self.vocab_depth = 0
        self.term_mode = None       # "dt" or "dd"
        self.current = {"heading": "", "anchor": "", "text": []}
        self.sections.append(self.current)

    def parent_id(self):
        """id of the heading's direct parent (e.g. <section id=...>), if any."""
        return self.stack[-1][1] if self.stack else ""

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = (attrs.get("class") or "").split()
        if tag in VOID_TAGS:
            if tag == "br":
                self.handle_data(" ")
            return
        skip = tag in SKIP_TAGS or "breadcrumb" in classes or "site-header" in classes or "back-to-top" in classes or "lecture-channel" in classes \
            or attrs.get("hidden") is not None
        is_vocab = tag == "dl" and "vocabulary-entries" in classes
        self.stack.append((tag, attrs.get("id", ""), skip, is_vocab))
        if skip:
            self.skip_depth += 1
            return
        if tag == "title":
            self.in_title = True
        if is_vocab:
            self.vocab_depth += 1
        if self.skip_depth:
            return
        if self.vocab_depth and tag in ("dt", "dd"):
            self.term_mode = tag
            if tag == "dt":
                self.terms.append({"term": [], "anchor": attrs.get("id", ""), "text": []})
            return
        if tag in HEADINGS and not self.vocab_depth:
            self.heading = (tag, attrs.get("id", ""), [])
        if tag in BLOCK_TAGS:
            self.handle_data(" ")

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        # pop up to the matching tag (tolerate sloppy HTML)
        idx = None
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                idx = i
                break
        if idx is None:
            return
        while len(self.stack) > idx:
            t, ident, skip, is_vocab = self.stack.pop()
            if skip:
                self.skip_depth -= 1
            if is_vocab:
                self.vocab_depth -= 1
            if t == "title":
                self.in_title = False
            if t in ("dt", "dd"):
                self.term_mode = None
            if self.heading and t == self.heading[0]:
                htag, hid, htext = self.heading
                self.heading = None
                text = norm("".join(htext))
                if htag == "h1" and not self.h1:
                    self.h1 = text
                    self.current["text"].append(" ")
                    continue
                anchor = hid or self.parent_id() or ("h-" + slugify(text) if text else "")
                self.current = {"heading": text, "anchor": anchor, "text": []}
                self.sections.append(self.current)
        if tag in BLOCK_TAGS:
            self.handle_data(" ")

    def handle_data(self, data):
        if self.in_title:
            self.title += data
            return
        if self.skip_depth:
            return
        if self.heading is not None:
            self.heading[2].append(data)
            return
        if self.vocab_depth and self.terms and self.term_mode:
            key = "term" if self.term_mode == "dt" else "text"
            self.terms[-1][key].append(data)
            return
        if self.vocab_depth:
            return
        self.current["text"].append(data)


def index_page(relpath, records):
    with open(os.path.join(ROOT, relpath), encoding="utf-8", errors="replace") as fh:
        source = fh.read()
    parser = PageParser()
    try:
        parser.feed(source)
        parser.close()
    except Exception as error:  # noqa: BLE001 - keep building on malformed pages
        print("  warning: could not parse %s: %s" % (relpath, error), file=sys.stderr)
        return
    page_title = norm(parser.h1) or norm(parser.title) or os.path.basename(relpath)
    doc_title = norm(parser.title)
    if doc_title and doc_title != page_title:
        page_title = "%s (%s)" % (page_title, re.sub(r"^.*? - ", "", doc_title))
    cls = class_of(relpath)
    base = url_for(relpath)
    for sec in parser.sections:
        text = norm("".join(sec["text"]))[:MAX_SECTION_CHARS]
        if not text and not sec["heading"]:
            continue
        if not text and len(parser.sections) > 1 and sec is parser.sections[0]:
            continue
        records.append({"t": "note", "c": cls, "p": page_title, "h": sec["heading"],
                        "u": base + ("#" + sec["anchor"] if sec["anchor"] else ""), "x": text})
    for term in parser.terms:
        name = norm("".join(term["term"]))
        if not name:
            continue
        anchor = term["anchor"] or "term-" + slugify(name)
        records.append({"t": "vocab", "c": cls, "p": page_title, "h": name,
                        "u": base + "#" + anchor,
                        "x": re.sub(r"\s*\(Lecture sources?\)$", "", norm("".join(term["text"])))})


def vtt_seconds(stamp):
    parts = stamp.replace(",", ".").split(":")
    seconds = 0.0
    for part in parts:
        seconds = seconds * 60 + float(part)
    return seconds


def fmt_time(seconds):
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return "%d:%02d:%02d" % (h, m, s) if h else "%d:%02d" % (m, s)


def index_transcript(relpath, records, lecture_pages, page_titles):
    parts = relpath.split("/")
    cls = class_of(relpath)
    date = parts[-2]
    with open(os.path.join(ROOT, relpath), encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()
    cues = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if "-->" in line:
            start = vtt_seconds(line.split("-->")[0].strip().split(" ")[0])
            text = []
            i += 1
            while i < len(lines) and lines[i].strip():
                text.append(lines[i].strip())
                i += 1
            cues.append((start, " ".join(text)))
        i += 1
    if not cues:
        return
    note = lecture_pages.get((cls, date))
    target = url_for(note) if note else url_for("classes/%s/archive/recordings.html" % cls)
    title = page_titles.get(note, "") if note else ""
    page_title = "Lecture %s transcript" % date + (" - " + title if title else "")
    chunks = {}
    for start, text in cues:
        chunks.setdefault(int(start // 60), []).append(text)
    for minute in sorted(chunks):
        pieces = []
        last_speaker = None
        for text in chunks[minute]:
            match = re.match(r"^([^:]{1,40}):\s*(.*)$", text)
            if match:
                speaker, said = match.group(1), match.group(2)
                if speaker != last_speaker:
                    pieces.append(speaker + ": " + said)
                    last_speaker = speaker
                else:
                    pieces.append(said)
            else:
                pieces.append(text)
        records.append({"t": "transcript", "c": cls, "p": page_title, "h": fmt_time(minute * 60),
                        "u": target, "a": url_for(relpath), "x": norm(" ".join(pieces))})


def index_pdf(relpath, records, pdftotext):
    try:
        result = subprocess.run([pdftotext, "-layout", "-enc", "UTF-8", os.path.join(ROOT, relpath), "-"],
                                capture_output=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as error:
        print("  warning: pdftotext failed on %s: %s" % (relpath, error), file=sys.stderr)
        return
    text = result.stdout.decode("utf-8", errors="replace")
    pages = text.split("\f")
    cls = class_of(relpath)
    name = os.path.splitext(os.path.basename(relpath))[0]
    for number, page in enumerate(pages, start=1):
        body = norm(page)
        if len(body) < 3:
            continue
        first = norm(next((l for l in page.splitlines() if l.strip()), ""))[:90]
        records.append({"t": "slides", "c": cls, "p": name, "h": "Page %d: %s" % (number, first),
                        "u": url_for(relpath) + "#page=%d" % number, "x": body[:MAX_SECTION_CHARS]})


def main():
    records = []
    pages = collect(lambda r: r.endswith(".html"))
    page_titles = {}
    lecture_pages = {}
    for relpath in pages:
        before = len(records)
        index_page(relpath, records)
        if len(records) > before:
            page_titles[relpath] = re.sub(r" \(.*\)$", "", records[before]["p"])
        match = re.search(r"/(\d{4}-\d{2}-\d{2})\.html$", relpath)
        if match:
            lecture_pages.setdefault((class_of(relpath), match.group(1)), relpath)
    print("Indexed %d HTML pages" % len(pages))

    transcripts = collect(lambda r: r.endswith(".transcript.vtt") and "/archive/recordings/" in r)
    for relpath in transcripts:
        index_transcript(relpath, records, lecture_pages, page_titles)
    print("Indexed %d transcripts" % len(transcripts))

    pdftotext = shutil.which("pdftotext")
    if pdftotext:
        # Handouts filed outside "Lecture Slides/" (statistics S2/S3 in w10, S4 in the archive).
        extra_slides = {
            "classes/principles-of-iq/w10/(S2) Statistics Probability.pdf",
            "classes/principles-of-iq/w10/(S3) Statistics Inferential.pdf",
            "classes/principles-of-iq/archive/files/lecture-slides/(S4) Statistical Process Control wihtout ISO.pdf",
        }
        slides = collect(lambda r: r.lower().endswith(".pdf") and ("/Lecture Slides/" in r or r in extra_slides))
        for relpath in slides:
            index_pdf(relpath, records, pdftotext)
        print("Indexed %d slide PDFs" % len(slides))
    else:
        print("pdftotext not found; skipping slide PDFs")

    counts = {}
    for record in records:
        counts[record["t"]] = counts.get(record["t"], 0) + 1
    payload = json.dumps(records, ensure_ascii=False, separators=(",", ":"))
    payload = payload.replace("},{", "},\n{")
    with open(OUT, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("// Generated by scripts/build-search-index.py - do not edit by hand.\n")
        fh.write("window.SEARCH_CLASSES = %s;\n" % json.dumps(CLASS_NAMES, ensure_ascii=False))
        fh.write("window.SEARCH_INDEX = %s;\n" % payload)
    print("Wrote %s: %d records %s, %.0f KB" % (rel(OUT), len(records), counts, os.path.getsize(OUT) / 1024))


if __name__ == "__main__":
    main()
