"""Custom feeds — add RSS feeds (and new topics) without touching code or config.json.

They live in docs/data/custom_feeds.json, which the app edits (config → # sources, through
the GitHub API) and this file can edit from a terminal:

    python fetcher/feeds.py list
    python fetcher/feeds.py check  https://example.com/feed.xml
    python fetcher/feeds.py add    https://example.com/feed.xml --topic dev [--name "Example"] [--slow] [--only "word, other word"]
    python fetcher/feeds.py add    https://f1.example/rss --topic "Formula 1" --describe "Race results, team news, technical rules"
    python fetcher/feeds.py remove https://example.com/feed.xml

File format (the app writes the same shape):
    {"topics": [{"name", "short", "describe"}],
     "feeds":  [{"name", "url", "topic", "max_age_hours"?, "keywords"?, "added"}]}
A feed's "topic" is a topic name or short name, from config.json or from "topics" above.
"""
import argparse
import json
import re
import sys
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "config.json"
CUSTOM = ROOT / "docs" / "data" / "custom_feeds.json"
URL_OK = re.compile(r"^https?://[^\s/$.?#][^\s]*$", re.I)
DEFAULT_HOME = {"min_score": 7, "max": 3}


def load_custom(path=None):
    """Never crashes the pipeline: a broken file just means no custom feeds this run."""
    path = path or CUSTOM
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {"topics": [], "feeds": []}
    except (ValueError, OSError) as e:
        print(f"  ! {path.name} is not valid JSON ({e}) — ignoring custom feeds")
        return {"topics": [], "feeds": []}
    topics = [t for t in data.get("topics", []) if isinstance(t, dict) and str(t.get("name", "")).strip()]
    feeds = [f for f in data.get("feeds", []) if isinstance(f, dict) and URL_OK.match(str(f.get("url", "")))]
    return {"topics": topics, "feeds": feeds}


def save_custom(data, path=None):
    path = path or CUSTOM
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")


def slug(name, taken):
    base = re.sub(r"[^a-z0-9]", "", name.lower())[:8] or "topic"
    s, n = base, 2
    while s in taken:
        s, n = f"{base}{n}", n + 1
    return s


def find_topic(topics, ref):
    ref = str(ref or "").strip().lower()
    return next((t for t in topics if t["name"].lower() == ref or t.get("short", "").lower() == ref), None)


def merge(config, custom):
    """config.json + custom_feeds.json -> one config. Custom feeds/topics are tagged custom=True.
    Returns the merged config; problems are reported in merged["custom_problems"] {url: reason}."""
    cfg = deepcopy(config)
    topics = cfg["topics"]
    problems = {}
    for t in custom["topics"]:
        name = t["name"].strip()[:40]
        if find_topic(topics, name):
            continue  # already exists (built-in or duplicate): feeds just join it
        topics.append({
            "name": name,
            "short": slug(t.get("short") or name, {x.get("short") for x in topics}),
            "describe": str(t.get("describe") or f"News about {name}.")[:400],
            "home": DEFAULT_HOME,
            "feeds": [], "keywords": [], "custom": True,
        })
    known = {f["url"].rstrip("/").lower() for t in topics for f in t.get("feeds", [])}
    for f in custom["feeds"]:
        url = f["url"].strip()
        if url.rstrip("/").lower() in known:
            problems[url] = "already a built-in feed"
            continue
        topic = find_topic(topics, f.get("topic"))
        if not topic:
            problems[url] = f"unknown topic {f.get('topic')!r}"
            continue
        feed = {"name": str(f.get("name") or url)[:60], "url": url, "custom": True}
        if f.get("max_age_hours"):
            feed["max_age_hours"] = int(f["max_age_hours"])
        words = [w.strip().lower() for w in f.get("keywords") or [] if str(w).strip()]
        if words:
            feed["keywords"] = words
        topic.setdefault("feeds", []).append(feed)
        known.add(url.rstrip("/").lower())
    cfg["custom_problems"] = problems
    return cfg


def load_config():
    """What main.py / rescore.py use: config.json with the custom feeds merged in."""
    return merge(json.loads(CONFIG.read_text()), load_custom())


# ---------------- CLI ----------------
def _check(url):
    from sources import download, parse_feed
    try:
        arts = parse_feed(download(url), "check")
    except Exception as e:
        return None, e
    return arts, None


def main(argv=None):
    ap = argparse.ArgumentParser(description="Manage newsdex custom feeds (docs/data/custom_feeds.json)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="show custom feeds and topics")
    c = sub.add_parser("check", help="download + parse a feed without saving it")
    c.add_argument("url")
    a = sub.add_parser("add", help="add a feed (checks it first)")
    a.add_argument("url")
    a.add_argument("--topic", required=True, help="existing topic name/short, or a new topic name (needs --describe)")
    a.add_argument("--name", help="display name (default: the site's hostname)")
    a.add_argument("--describe", help="new topic only: what stories you want — the AI scores against this")
    a.add_argument("--slow", action="store_true", help="slow blog: keep posts up to 7 days old (default 48h)")
    a.add_argument("--only", help="comma-separated words; keep only stories that mention one")
    a.add_argument("--force", action="store_true", help="save even if the feed can't be fetched right now")
    r = sub.add_parser("remove", help="remove a custom feed")
    r.add_argument("url")
    args = ap.parse_args(argv)

    base = json.loads(CONFIG.read_text())
    data = load_custom()

    if args.cmd == "list":
        if not data["feeds"]:
            print("No custom feeds yet. Add one: python fetcher/feeds.py add <url> --topic <topic>")
        for f in data["feeds"]:
            extra = (" · slow" if f.get("max_age_hours") else "") + (f" · only: {', '.join(f['keywords'])}" if f.get("keywords") else "")
            print(f"  [{f['topic']}] {f['name']}  {f['url']}{extra}")
        for t in data["topics"]:
            print(f"  topic {t['name']!r}: {t.get('describe', '')}")
        print("Topics you can use:", ", ".join(t.get("short", t["name"]) for t in merge(base, data)["topics"]))
        return 0

    if args.cmd == "check":
        arts, err = _check(args.url)
        if err:
            print(f"✗ {err}")
            return 1
        print(f"✓ {len(arts)} items")
        for x in arts[:5]:
            print(f"  {x['published'].date() if x['published'] else '?'}  {x['title'][:90]}")
        return 0

    if args.cmd == "remove":
        key = args.url.rstrip("/").lower()
        keep = [f for f in data["feeds"] if f["url"].rstrip("/").lower() != key]
        if len(keep) == len(data["feeds"]):
            print("Not a custom feed (built-in feeds live in config.json).")
            return 1
        used = {str(f["topic"]).lower() for f in keep}
        data = {"feeds": keep,
                "topics": [t for t in data["topics"] if t["name"].lower() in used or t.get("short", "").lower() in used]}
        save_custom(data)
        print("Removed.")
        return 0

    # add
    if not URL_OK.match(args.url):
        print("URL must start with http:// or https://")
        return 1
    merged = merge(base, data)
    if any(f["url"].rstrip("/").lower() == args.url.rstrip("/").lower() for t in merged["topics"] for f in t.get("feeds", [])):
        print("That feed is already in newsdex.")
        return 1
    topic = find_topic(merged["topics"], args.topic)
    if not topic:
        if not args.describe:
            print(f"No topic {args.topic!r}. Use one of: "
                  + ", ".join(t.get("short", t["name"]) for t in merged["topics"])
                  + ", or create it with --describe \"what you want from it\".")
            return 1
        data["topics"].append({"name": args.topic.strip()[:40], "describe": args.describe.strip()[:400]})
        topic_name = args.topic.strip()[:40]
    else:
        topic_name = topic["name"]
    arts, err = _check(args.url)
    if err and not args.force:
        print(f"✗ Couldn't read that feed: {err}\n  (use --force to save it anyway)")
        return 1
    if arts is not None:
        print(f"✓ feed works: {len(arts)} items")
    from urllib.parse import urlparse
    feed = {"name": (args.name or urlparse(args.url).hostname or args.url).removeprefix("www.")[:60],
            "url": args.url.strip(), "topic": topic_name,
            "added": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    if args.slow:
        feed["max_age_hours"] = 168
    if args.only:
        feed["keywords"] = [w.strip().lower() for w in args.only.split(",") if w.strip()]
    data["feeds"].append(feed)
    save_custom(data)
    print(f"Added {feed['name']} → {topic_name}. It's picked up on the next fetch run.")
    return 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    sys.exit(main())
