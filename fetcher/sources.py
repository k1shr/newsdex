"""Step 1: FETCH — pull articles from RSS / Atom feeds.

Uses only the Python standard library, so GitHub Actions needs no pip install.
"""
import gzip
import hashlib
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html import unescape

UA = "Mozilla/5.0 (news-notifier; +https://github.com/k1shr)"
ATOM = "{http://www.w3.org/2005/Atom}"
MEDIA = "{http://search.yahoo.com/mrss/}"
IMG_RE = re.compile(r"""<img[^>]+src=["'](https://[^"']+)["']""", re.I)


def google_news_url(query, region):
    """Google News search as RSS. 'when:1d' = only the last day."""
    q = urllib.parse.quote(f"{query} when:1d")
    return (f"https://news.google.com/rss/search?q={q}"
            f"&hl={region['hl']}&gl={region['gl']}&ceid={region['ceid']}")


def download(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read()
    # Some servers (e.g. deepmind.google) gzip the feed even though we never asked for it.
    if body[:2] == b"\x1f\x8b":
        body = gzip.decompress(body)
    return body


HN_NOISE = re.compile(r"(Article URL|Comments URL):\s*\S+|Points:\s*\d+|# Comments:\s*\d+")


def clean(text):
    """Strip HTML tags, Hacker News boilerplate and extra spaces from a snippet."""
    text = re.sub(r"<[^>]+>", " ", unescape(text or ""))
    text = HN_NOISE.sub(" ", text)
    return re.sub(r"\s+", " ", text).strip()


def parse_date(s):
    if not s:
        return None
    s = s.strip()
    try:
        d = parsedate_to_datetime(s)          # RSS: "Sat, 28 Nov 2026 06:00:00 GMT"
    except (TypeError, ValueError):
        try:
            d = datetime.fromisoformat(s.replace("Z", "+00:00"))  # Atom: ISO 8601
        except ValueError:
            return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(timezone.utc)


def find_image(el, *html_blobs):
    """Best-effort thumbnail from an RSS item / Atom entry. https only."""
    for m in el.iter(MEDIA + "thumbnail"):
        if (m.get("url") or "").startswith("https://"):
            return m.get("url")
    for m in el.iter(MEDIA + "content"):
        url = m.get("url") or ""
        kind = (m.get("medium") or m.get("type") or "")
        if url.startswith("https://") and ("image" in kind or not kind):
            return url
    enc = el.find("enclosure")
    if enc is not None and (enc.get("type") or "").startswith("image/") \
            and (enc.get("url") or "").startswith("https://"):
        return enc.get("url")
    for blob in html_blobs:
        m = IMG_RE.search(unescape(blob or ""))
        if m:
            return m.group(1).replace("&amp;", "&")
    return ""


def article_id(link, title):
    # Same story, same id -> lets us skip what we've already seen.
    return hashlib.sha1((link or title).encode()).hexdigest()[:16]


def parse_feed(xml_bytes, source_name):
    """Handles both RSS 2.0 (<item>) and Atom (<entry>) feeds."""
    root = ET.fromstring(xml_bytes)
    out = []

    for item in root.iter("item"):  # RSS 2.0
        title = clean(item.findtext("title"))
        link = (item.findtext("link") or "").strip()
        src = item.find("source")
        publisher = clean(src.text) if src is not None and src.text else source_name
        # Google News titles look like "Headline - Publisher"; drop the suffix.
        if publisher and title.endswith(" - " + publisher):
            title = title[: -len(" - " + publisher)]
        desc = item.findtext("description")
        cats = [clean(c.text) for c in item.findall("category") if c.text][:6]
        snippet = clean(desc)
        if snippet.lower() in ("comments", "comment", "read more", "continue reading"):
            snippet = ""  # Lobsters/HN-style feeds: the description is just a link label
        if cats:
            snippet = (f"[tags: {', '.join(cats)}] " + snippet).strip()
        out.append({
            "title": title,
            "link": link,
            "snippet": snippet[:300],
            "source": publisher,
            "published": parse_date(item.findtext("pubDate")),
            "image": find_image(item, desc),
        })

    for entry in root.iter(ATOM + "entry"):  # Atom (YouTube, GitHub releases, …)
        link_el = entry.find(ATOM + "link")
        body = (entry.findtext(ATOM + "content") or entry.findtext(ATOM + "summary")
                or entry.findtext(f".//{MEDIA}description"))  # YouTube keeps it in media:description
        out.append({
            "title": clean(entry.findtext(ATOM + "title")),
            "link": link_el.get("href", "") if link_el is not None else "",
            "snippet": clean(body)[:300],
            "image": find_image(entry, body),
            "source": source_name,
            "published": parse_date(entry.findtext(ATOM + "updated")
                                    or entry.findtext(ATOM + "published")),
        })

    for a in out:
        a["id"] = article_id(a["link"], a["title"])
    return [a for a in out if a["title"]]


# url -> {"ok": bool, "items": n} or {"ok": False, "error": "..."} for the last fetch_all() run.
# main.py publishes it for custom feeds so the app can show whether a feed you added works.
FEED_STATUS = {}


def _short_error(e):
    if isinstance(e, ET.ParseError):  # check first: ParseError also has a numeric .code
        return "not an RSS/Atom feed (got a web page?)"
    if isinstance(e, urllib.error.HTTPError):
        return f"HTTP {e.code}"
    return (str(getattr(e, "reason", "") or e) or type(e).__name__)[:120]


VIDEO = re.compile(r"(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com)", re.I)


def _get_feed(job):
    """job = dict(label, url, source, topic, kind, max_age, keywords). Returns (job, articles | error).

    Per-feed options in config.json:
      max_age_hours   slow blogs (Arch news, Project Zero, CTFtime) may keep older posts
      keyword_filter  true -> keep only items that mention one of the topic's keywords
                      (e.g. Tirunelveli stories out of The Hindu's whole Tamil Nadu feed)
      keywords        a feed's own word list (custom feeds) -> same filtering with those words
    """
    try:
        arts = parse_feed(download(job["url"]), job["source"])
    except Exception as e:
        FEED_STATUS[job["url"]] = {"ok": False, "error": _short_error(e)}
        return job, e
    FEED_STATUS[job["url"]] = {"ok": True, "items": len(arts)}
    # Articles only: never video links (owner's rule), even when a news search returns one.
    arts = [a for a in arts if not VIDEO.search(a["link"]) and a["source"].lower() != "youtube"]
    if job["keywords"]:
        arts = [a for a in arts
                if any(k in (a["title"] + " " + a["snippet"]).lower() for k in job["keywords"])]
    for a in arts:
        if job["topic"]:
            a["hint_topic"] = job["topic"]
        if job["max_age"]:
            a["max_age_hours"] = job["max_age"]
    return job, arts


def fetch_all(config):
    """Returns (topic_articles, general_articles).

    topic_articles   -> came from a topic's own feeds / searches, so already on-topic
    general_articles -> broad feeds that need keyword pre-filtering
    Feeds are downloaded in parallel so ~30 feeds take a few seconds, not a minute.
    """
    def job(label, url, source, topic=None, kind="topic", feed=None):
        feed = feed or {}
        return {"label": label, "url": url, "source": source, "topic": topic and topic["name"],
                "kind": kind, "max_age": feed.get("max_age_hours"),
                "keywords": feed.get("keywords")
                            or (topic["keywords"] if topic and feed.get("keyword_filter") else None)}

    jobs = []
    for topic in config["topics"]:
        for feed in topic.get("feeds", []):
            jobs.append(job(f"{topic['name']} :: {feed['name']}", feed["url"], feed["name"], topic, feed=feed))
        for q in topic.get("queries", []):
            jobs.append(job(f"{topic['name']} :: search {q!r}", google_news_url(q, config["region"]),
                            "Google News", topic))
    for feed in config.get("general_feeds", []):
        jobs.append(job(feed["name"], feed["url"], feed["name"], kind="general", feed=feed))

    topic_articles, general_articles = [], []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for j, result in pool.map(_get_feed, jobs):
            if isinstance(result, Exception):
                print(f"  ! failed: {j['label']}: {result}")
                continue
            print(f"  {len(result):3d}  {j['label']}")
            (topic_articles if j["kind"] == "topic" else general_articles).extend(result)
    return topic_articles, general_articles


# ---------- thumbnails for feeds that don't ship one ----------
OG_TAG = re.compile(r"""<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]*>""", re.I)
OG_CONTENT = re.compile(r"""content=["']([^"']+)["']""", re.I)


DESC_TAG = re.compile(r"""<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]*>""", re.I)
PARA = re.compile(r"<p[^>]*>(.*?)</p>", re.I | re.S)
BOILER = re.compile(r"cookie|subscribe|newsletter|sign up|all rights reserved|advertis|javascript", re.I)


def page_info(url, max_chars=1500):
    """Fetch an article page once: its og:image and the opening text (meta description +
    first real paragraphs). Gives the LLM something beyond the headline to summarise."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html"})
        with urllib.request.urlopen(req, timeout=8) as r:
            if "html" not in (r.headers.get("Content-Type") or "html"):
                return {"image": "", "text": ""}
            raw = r.read(400_000)
        if raw[:2] == b"\x1f\x8b":  # unasked-for gzip; the read may be cut off, so stream-decompress
            raw = zlib.decompressobj(16 + zlib.MAX_WBITS).decompress(raw, 2_000_000)
        html = raw.decode("utf-8", "ignore")
    except Exception:
        return {"image": "", "text": ""}
    tag = OG_TAG.search(html)
    m = OG_CONTENT.search(tag.group(0)) if tag else None
    img = unescape(m.group(1)).strip() if m else ""
    parts = []
    d = DESC_TAG.search(html)
    dm = OG_CONTENT.search(d.group(0)) if d else None
    if dm:
        parts.append(clean(dm.group(1)))
    for raw in PARA.findall(html):
        t = clean(raw)
        if len(t) > 60 and not BOILER.search(t) and t not in parts:
            parts.append(t)
        if sum(map(len, parts)) > max_chars:
            break
    return {"image": img if img.startswith("https://") else "", "text": " ".join(parts)[:max_chars]}


def og_image(url):
    return page_info(url)["image"]


def fetch_pages(articles, limit):
    """page_info for up to `limit` direct links, in parallel. Returns {id: text}; fills missing images."""
    todo = [a for a in articles if a.get("link", "").startswith("https://")
            and "news.google.com" not in a["link"]][:limit]
    texts = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for a, info in zip(todo, pool.map(lambda a: page_info(a["link"]), todo)):
            if info["image"] and not a.get("image"):
                a["image"] = info["image"]
            if len(info["text"]) > 120:
                texts[a["id"]] = info["text"]
    return texts


def fill_og_images(articles, limit):
    """Best-scored articles first. Google News links are redirects, so they're skipped."""
    todo = [a for a in articles
            if not a.get("image") and a.get("link", "").startswith("https://")
            and "news.google.com" not in a["link"]]
    todo.sort(key=lambda a: a.get("score", 0), reverse=True)
    todo = todo[:limit]
    if not todo:
        return 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        for a, img in zip(todo, pool.map(lambda a: og_image(a["link"]), todo)):
            if img:
                a["image"] = img
    return sum(1 for a in todo if a.get("image"))
