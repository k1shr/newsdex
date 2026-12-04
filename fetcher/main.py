"""The pipeline: fetch -> dedupe -> pre-filter -> classify -> save -> notify.

Run locally:   LLM_API_KEY=gsk_... python fetcher/main.py
GitHub Actions runs this every 30 min (see .github/workflows/fetch.yml).
"""
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from classify import LAST_ERROR, briefing, classify, deep_summaries
from feeds import load_config
from notify import send_ntfy, send_webpush
from sources import FEED_STATUS, fetch_all, fetch_pages, fill_og_images

ROOT = Path(__file__).resolve().parent.parent
NEWS = ROOT / "docs" / "data" / "news.json"   # the website reads this file


def load_dotenv():
    """Local runs: read KEY=value lines from ./.env (gitignored) without overriding real env vars."""
    env = ROOT / ".env"
    if not env.exists():
        return
    for line in env.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def load_news():
    if NEWS.exists():
        return json.loads(NEWS.read_text())
    return {"updated": None, "articles": []}


def matches_keywords(article, config):
    text = (article["title"] + " " + article["snippet"]).lower()
    return any(k in text for t in config["topics"] for k in t["keywords"])


def build_topic_meta(config):
    """Per-topic info for the app: front-page rule, custom flag, and the feed list
    (config → # sources shows it, so you can see what's covered and spot duplicates)."""
    return [{"name": t["name"], "short": t.get("short", t["name"].lower()),
             "home": t.get("home", {"min_score": 7, "max": 3}),
             **({"custom": True} if t.get("custom") else {}),
             "feeds": [{"name": f["name"], "url": f["url"], **({"custom": True} if f.get("custom") else {})}
                       for f in t.get("feeds", [])]}
            for t in config["topics"]]


def main():
    load_dotenv()
    config = load_config()  # config.json + docs/data/custom_feeds.json (feeds added from the app)
    now = datetime.now(timezone.utc)
    news = load_news()

    # AI available now? Forget stories that were only keyword-scored, so they're
    # fetched again as "new" and get a real score + summary (if still in the feeds).
    if os.environ.get("LLM_API_KEY"):
        before = len(news["articles"])
        news["articles"] = [a for a in news["articles"] if a.get("by") != "keywords"]
        if len(news["articles"]) < before:
            print(f"Re-scoring {before - len(news['articles'])} keyword-only stories with the LLM")

    # Step 2: DEDUPE — ids we already stored are skipped (saves LLM calls)
    seen_ids = {a["id"] for a in news["articles"]}
    seen_titles = {a["title"].lower() for a in news["articles"]}

    print("Fetching...")
    topic_arts, general_arts = fetch_all(config)

    # Pre-filter broad feeds with keywords so the LLM only sees likely matches
    general_arts = [a for a in general_arts if matches_keywords(a, config)]

    cutoff = now - timedelta(hours=config["max_article_age_hours"])
    fresh, batch_ids = [], set()
    for a in topic_arts + general_arts:
        if a["id"] in seen_ids or a["id"] in batch_ids:
            continue
        if a["title"].lower() in seen_titles:  # same headline, different link
            continue
        max_age = a.pop("max_age_hours", None)
        if a["published"] and a["published"] < (now - timedelta(hours=max_age) if max_age else cutoff):
            continue
        batch_ids.add(a["id"])
        seen_titles.add(a["title"].lower())
        fresh.append(a)
    # Free LLM tiers are rate limited: classify the newest N now, the rest next run
    # (unclassified ones aren't saved, so they come back as "new" next time).
    # Round-robin across topics so a busy feed (ET Markets posts ~25/day) can't
    # starve the quiet ones (Arch news, CTFtime) when we hit the cap.
    fresh.sort(key=lambda a: a["published"] or now, reverse=True)
    cap = config.get("max_classify_per_run", 120)
    if len(fresh) > cap:
        queues = {}
        for a in fresh:
            queues.setdefault(a.get("hint_topic", ""), []).append(a)
        picked = []
        while len(picked) < cap:
            for q in queues.values():
                if q and len(picked) < cap:
                    picked.append(q.pop(0))
        print(f"{len(fresh)} new, classifying {cap} this run (round-robin by topic)")
        fresh = picked
    print(f"{len(fresh)} new articles to classify")

    print("Classifying...")
    classify(fresh, config)

    # Deep summaries: read the article itself for the stories you'll actually see (score >= 6),
    # because feed snippets are often just the headline again.
    if os.environ.get("LLM_API_KEY"):
        important_first = sorted((a for a in fresh if a["by"] == "ai" and a["score"] >= 6),
                                 key=lambda a: -a["score"])
        texts = fetch_pages(important_first, config.get("deep_summaries_per_run", 25))
        if texts:
            print(f"Deep summaries: {deep_summaries(important_first, texts, config)}/{len(texts)} rewritten from article text")
    found = fill_og_images([a for a in fresh if a["score"] >= 5],
                           config.get("og_image_lookups_per_run", 40))
    print(f"Thumbnails: {sum(1 for a in fresh if a.get('image'))}/{len(fresh)} ({found} via og:image)")

    for a in fresh:
        a["published"] = (a["published"] or now).isoformat()
        a["fetched"] = now.isoformat()
        a.pop("hint_topic", None)

    # Step 4: SAVE — merge, drop old stuff, newest first
    keep_after = (now - timedelta(days=config["keep_days"])).isoformat()
    articles = [a for a in fresh + news["articles"] if a["fetched"] >= keep_after]
    articles.sort(key=lambda a: a["published"], reverse=True)
    topics = [t["name"] for t in config["topics"]]
    vapid_pub = os.environ.get("VAPID_PUBLIC_KEY", "")  # public key: safe to publish
    # "home" = how this topic competes for the front page: {min_score, max, section?}
    topic_meta = build_topic_meta(config)
    # Health of feeds added from the app: works / broken (why) / rejected (duplicate, unknown topic)
    feed_status = {f["url"]: FEED_STATUS.get(f["url"], {"ok": False, "error": "not fetched"})
                   for t in config["topics"] for f in t.get("feeds", []) if f.get("custom")}
    feed_status.update({url: {"ok": False, "error": why} for url, why in config["custom_problems"].items()})
    unchanged = (not fresh and len(articles) == len(news["articles"])
                 and news.get("topics") == topics and news.get("topicMeta") == topic_meta
                 and news.get("feedStatus", {}) == feed_status
                 and news.get("app") == config.get("app")
                 and news.get("wow") == config.get("wow")
                 and news.get("vapidPublicKey", "") == vapid_pub)
    if unchanged:
        print("Nothing new — not rewriting news.json (avoids empty commits)")
        return

    # AI briefing of the last 24h — only rebuilt when new AI-scored stories arrived
    # The briefing is the priciest call per run. Rewrite it only when it's missing, older than
    # `briefing_every_hours`, or something big (8+) just arrived — saves most of the daily token budget.
    brief = news.get("briefing")
    stale_after = (now - timedelta(hours=config.get("briefing_every_hours", 3))).isoformat()
    big_news = any(a["by"] == "ai" and a["score"] >= 8 for a in fresh)
    if any(a["by"] == "ai" for a in fresh) and (not brief or brief.get("generated", "") < stale_after or big_news):
        print("Writing briefing...")
        day_ago = (now - timedelta(hours=24)).isoformat()
        brief = briefing([a for a in articles if a["published"] >= day_ago], config, now.isoformat()) or brief
    if brief and brief.get("generated", "") < (now - timedelta(hours=36)).isoformat():
        brief = None  # stale

    llm_on = bool(os.environ.get("LLM_API_KEY"))
    # Honest status for the app: key set but every call failed -> "error", with the reason.
    scored = sum(1 for a in fresh if a["by"] == "ai")
    if not llm_on:
        ai_meta = {"mode": "keywords", "model": None}
    elif fresh and not scored:
        ai_meta = {"mode": "error", "model": config["llm"]["model"],
                   "error": LAST_ERROR["msg"] or "all LLM calls failed — see the Actions log"}
    else:
        ai_meta = {"mode": "llm", "model": config["llm"]["model"]}
        if not fresh and news.get("ai", {}).get("mode") == "error":
            ai_meta = news["ai"]  # nothing new to prove it works yet
    NEWS.parent.mkdir(parents=True, exist_ok=True)
    NEWS.write_text(json.dumps(
        {"updated": now.isoformat(),
         "app": config.get("app", {"name": "newsdex", "owner": "me"}),
         "wow": config.get("wow", {"min_score": 5, "hours": 120}),
         "topics": topics,
         "topicMeta": topic_meta,
         "feedStatus": feed_status,
         "ai": ai_meta,
         "briefing": brief,
         "notifyMinScore": config["notify_min_score"],
         "vapidPublicKey": vapid_pub,
         "articles": articles},
        ensure_ascii=False, indent=1))
    print(f"Saved {len(articles)} articles")

    # Step 5: NOTIFY — only AI-scored, only the top few
    important = sorted(
        [a for a in fresh if a["by"] == "ai" and a["score"] >= config["notify_min_score"]],
        key=lambda a: a["score"], reverse=True,
    )[: config["max_notifications_per_run"]]
    site = os.environ.get("SITE_URL", "")
    pushed = send_webpush(important, site)
    ntfyd = sum(send_ntfy(a, site) for a in important)
    print(f"{len(important)} important -> {pushed} web pushes, {ntfyd} ntfy")


if __name__ == "__main__":
    sys.exit(main())
