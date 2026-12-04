"""Re-score every stored story with the CURRENT config.json (topics, describe rules, reader).

Run this after you change topics or scoring rules, so old stories follow the new rules too:
    python fetcher/rescore.py
Only rewrite summaries (from the article text) for stories scoring 6+, keeping scores:
    python fetcher/rescore.py --summaries
Re-rate the cheap "wow" score (niche, surprising, impressive) for all stored stories:
    python fetcher/rescore.py --wow
Free-tier pacing applies: ~240 stories take a few minutes.
"""
import json
import os
import sys
from datetime import datetime, timedelta, timezone

from classify import briefing, classify, deep_summaries, wow_scores
from sources import fetch_pages
from feeds import load_config
from main import NEWS, build_topic_meta, load_dotenv


def main():
    load_dotenv()
    if not os.environ.get("LLM_API_KEY"):
        sys.exit("LLM_API_KEY not set (put it in .env) — nothing to re-score with.")
    config = load_config()
    news = json.loads(NEWS.read_text())
    arts = news["articles"]
    names = {t["name"] for t in config["topics"]}
    if "--wow" in sys.argv:  # cheap titles-only pass: (re)rate wow for every stored story
        todo = [a for a in arts if a.get("by") == "ai"]
        print(f"Wow scores for {len(todo)} stories (titles only)...")
        print(f"Scored {wow_scores(todo, config)}/{len(todo)}")
        NEWS.write_text(json.dumps(news, ensure_ascii=False, indent=1))
        return

    if "--summaries" in sys.argv:  # only redo summaries of the stories that matter, keep scores
        top = sorted((a for a in arts if a.get("score", 0) >= 6 and a.get("by") == "ai"), key=lambda a: -a["score"])
        print(f"Deep summaries for {len(top)} stories scoring 6+ (scores kept)...")
        texts = fetch_pages(top, 120)
        print(f"Rewrote {deep_summaries(top, texts, config)}/{len(texts)} summaries")
        NEWS.write_text(json.dumps(news, ensure_ascii=False, indent=1))
        return

    print(f"Re-scoring {len(arts)} stories with {config['llm']['model']}...")
    for a in arts:
        for k in ("score", "by", "summary", "why", "tags"):
            a.pop(k, None)
        a.setdefault("snippet", "")
        if a.get("topic") in names:
            a["hint_topic"] = a["topic"]  # keyword fallback keeps the old topic if the LLM skips one
    classify(arts, config)
    for a in arts:
        a.pop("hint_topic", None)

    now = datetime.now(timezone.utc)
    day_ago = (now - timedelta(hours=24)).isoformat()
    print("Writing briefing...")
    news["briefing"] = briefing([a for a in arts if a["published"] >= day_ago], config, now.isoformat()) \
        or news.get("briefing")
    news["ai"] = {"mode": "llm", "model": config["llm"]["model"]}
    news["topicMeta"] = build_topic_meta(config)
    news["topics"] = [t["name"] for t in config["topics"]]
    news["updated"] = now.isoformat()
    NEWS.write_text(json.dumps(news, ensure_ascii=False, indent=1))
    by_ai = sum(1 for a in arts if a["by"] == "ai")
    print(f"Done: {by_ai}/{len(arts)} scored by AI")


if __name__ == "__main__":
    main()
