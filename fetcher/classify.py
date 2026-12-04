"""Step 3: CLASSIFY — ask an LLM which topic each headline belongs to, how
important it is (0-10), a one-line summary, why it matters to the reader, and a
few tags. Then write a short "briefing" of the last 24h.

Groq's API speaks the OpenAI format, so any OpenAI-compatible provider works by
changing base_url + model in config.json.
"""
import json
import os
import re
import time
import urllib.error
import urllib.request

SYSTEM_PROMPT = """You are a strict news analyst for one reader: {reader}.
Most news is NOT worth their time. Be stingy with high scores.

Score guide:
 9-10  major + time-sensitive + directly on a topic (actively exploited zero-day, big open-weight model release,
       Arch Linux news needing manual intervention, Tirunelveli flood/red alert, Sensex/Nifty crash or RBI rate change)
 7-8   clearly relevant and genuinely new
 4-6   loosely related, minor update, or old news rehashed
 0-3   off-topic, clickbait, opinion, listicle, sponsored, deals/shopping, sports, entertainment, stock tips

TOPICS:
{topics}

Write for the reader's level: plain words, and briefly explain jargon the first time
(e.g. "RCE (attackers can run their own code)").

For every numbered headline return:
  i       the headline's number
  t       the first 4 words of THAT headline, copied exactly (used to check you matched the right one)
  topic   exact topic name from the list, or "Other"
  score   0-10
  summary max 25 words: ONLY facts that are NOT already in the headline (how, how much, who is
          affected, what to do). NEVER reword the headline. If the text adds nothing new, use ""
  why     max 12 words: why THIS reader should care (or "" if score < 5)
  tags    up to 3 short lowercase tags: CVE ids, products, vendors, techniques. Never the source/site
          name, a year, or generic words like "online", "news", "ctf", "update". Only use a CVE id
          that literally appears in the text — never invent or placeholder one ("cve-2024-xxxx")

  wow     0-10, SEPARATE from score: how jaw-dropping this is FOR THIS READER'S NICHES (security
          and hacking, Linux, AI/ML, coding/programming, science and space, chess, geopolitics, tech): a clever hack,
          a first-ever, a record, an unexpected twist, a big scandal in tech, a mind-blowing result,
          a mind-bending technical insight ("x86 is an octal machine"), an absurd-but-real project
          ("Kubernetes cluster made of browser tabs", "Linux compiled to WebAssembly").
          Most news is 0-4. Generic mainstream news (celebrities, sports other than chess, gold
          prices, donations, local crime), deals, opinion and routine updates: 0-2.
          Anything about death, killing, violence, crime victims, disasters or tragedy: ALWAYS 0.

Reply with JSON only:
{{"results": [{{"i": 0, "t": "...", "topic": "...", "score": 0, "wow": 0, "summary": "...", "why": "...", "tags": ["..."]}}]}}"""

WOW_PROMPT = """Rate each numbered headline 0-10 for WOW: how jaw-dropping it is for a CS student whose niches are
security/hacking, Linux, AI/ML, coding/programming, science and space, chess, geopolitics and tech — a clever hack, a first-ever,
a record, an unexpected twist, a big tech scandal, a mind-blowing result, a mind-bending technical insight
("x86 is an octal machine"), an absurd-but-real project ("Kubernetes cluster made of browser tabs").
Most news is 0-4. Generic mainstream news (celebrities, non-chess sports, gold prices, donations, local
crime), deals, opinion, routine updates, listicles: 0-2.
Anything about death, killing, violence, crime victims, disasters or tragedy: ALWAYS 0.
Reply with JSON only: {"results": [{"i": 0, "t": "<first 4 words of the headline>", "wow": 0}]}"""

BRIEF_PROMPT = """You are the terminal news assistant of {reader}.
Below are today's highest-rated stories (index. [topic score] title — summary).
Write a tight briefing. Reply with JSON only:
{{"headline": "<max 14 words: the single most important thing today>",
  "points": [{{"text": "<max 24 words, plain facts + what to do about it if anything>", "ref": <index>}}],
  "threat": "<one of: low, guarded, elevated, high, severe — based ONLY on the security stories>",
  "threat_reason": "<max 14 words>"}}
Give 3 to 5 points, most important first. Never invent facts that are not in the list."""

GENERIC_TAGS = {"ai", "news", "update", "security", "online", "ctf", "linux", "tech", "india", "market"}
TAG_OK = re.compile(r"[^a-z0-9.+#/_-]+")


def _topics_block(config):
    return "\n".join(f"- {t['name']}: {t['describe']}" for t in config["topics"])


def _reader(config):
    return config.get("reader", "a computer science student")


LAST_ERROR = {"msg": ""}  # surfaced in news.json so the app can say *why* AI is down


class ModelGone(Exception):
    """The configured model was retired / isn't available to this key."""


def _headers():
    return {"Authorization": "Bearer " + os.environ["LLM_API_KEY"],
            "Content-Type": "application/json", "User-Agent": "news-notifier"}


def _seconds(s):
    """Groq reset values look like '13.882s', '2m52.8s' or '450ms'."""
    total = 0.0
    for num, unit in re.findall(r"([\d.]+)(ms|h|m|s)", s or ""):
        total += float(num) * {"ms": 0.001, "s": 1, "m": 60, "h": 3600}[unit]
    return total


def resolve_model(config):
    """Pick the first available of llm.model + llm.fallback_models (free models get retired)."""
    llm = config["llm"]
    wanted = [llm["model"]] + llm.get("fallback_models", [])
    try:
        req = urllib.request.Request(llm["base_url"].rstrip("/") + "/models", headers=_headers())
        with urllib.request.urlopen(req, timeout=20) as r:
            available = {m["id"] for m in json.load(r).get("data", [])}
    except Exception as e:
        print(f"  couldn't list models ({e}); trying {wanted[0]}")
        return wanted
    usable = [m for m in wanted if m in available]
    if not usable:
        LAST_ERROR["msg"] = f"none of {wanted} available — update llm.model in config.json"
        print("  ! " + LAST_ERROR["msg"])
    elif usable[0] != wanted[0]:
        print(f"  ! {wanted[0]} not available, using {usable[0]}")
    return usable


def _call_llm(config, messages, retries=3):
    llm = config["llm"]
    payload = {
        "model": llm["model"],
        "messages": messages,
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
    }
    if "gpt-oss" in llm["model"]:
        payload["reasoning_effort"] = "low"  # less hidden "thinking" = fewer tokens per batch
    req = urllib.request.Request(llm["base_url"].rstrip("/") + "/chat/completions",
                                 data=json.dumps(payload).encode(), headers=_headers())
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                data = json.load(r)
                # Free tier = tokens per minute. If the budget is nearly spent, wait for the reset
                # instead of firing the next batch into a 429.
                remaining = int(r.headers.get("x-ratelimit-remaining-tokens") or 10**9)
                if remaining < llm.get("min_tokens_left", 4000):
                    wait = min(_seconds(r.headers.get("x-ratelimit-reset-tokens")) + 1, 65)
                    print(f"  token budget low ({remaining}), pausing {wait:.0f}s")
                    time.sleep(wait)
            return json.loads(data["choices"][0]["message"]["content"])
        except urllib.error.HTTPError as e:
            body = e.read()[:400].decode("utf-8", "ignore")
            if e.code == 429:  # rate limited anyway -> wait and retry
                wait = _seconds(e.headers.get("retry-after", "20") + "s")
                if wait > 120 or "per day" in body:  # daily quota used up: try the fallback model
                    LAST_ERROR["msg"] = f"{llm['model']}: daily limit reached"
                    print(f"  ! {llm['model']} daily limit reached")
                    raise ModelGone(llm["model"])
                wait = min(wait, 90)
                print(f"  rate limited, waiting {wait:.0f}s")
                time.sleep(wait)
                continue
            if e.code == 404 and "model_not_found" in body:
                raise ModelGone(llm["model"])
            if "json_validate_failed" in body:  # model produced broken JSON: just try again
                print(f"  bad JSON from model, retry {attempt + 1}/{retries}")
                continue
            LAST_ERROR["msg"] = f"HTTP {e.code}: {body[:160]}"
            print(f"  LLM error {e.code}: {body}")
            return None
        except (json.JSONDecodeError, KeyError, IndexError) as e:
            print(f"  unparseable reply ({e}), retry {attempt + 1}/{retries}")
        except Exception as e:
            LAST_ERROR["msg"] = str(e)[:160]
            print(f"  LLM error: {e}")
            time.sleep(5)
    return None


def _clean_tags(raw):
    out = []
    for t in raw if isinstance(raw, list) else []:
        t = TAG_OK.sub("-", str(t).lower()).strip("-")[:24]
        # placeholder/partial CVE ids ("cve-2024-xxxx", "cve-2024"), bare years, too-generic words
        if "xxx" in t or t.isdigit() or re.fullmatch(r"cve(-\d{4})?", t) or t in GENERIC_TAGS:
            continue
        if t and t not in out:
            out.append(t)
    return out[:3]


def _words(text, n=4):
    return re.sub(r"[^a-z0-9 ]", "", (text or "").lower()).split()[:n]


def _match(batch, r):
    """Return the article this result is really about, or None.

    LLMs sometimes shift indexes (result i=3 actually describes headline 4). The
    echoed first words ("t") must match the headline; if they don't, look for the
    headline they DO match, and if nothing matches, drop the result rather than
    put one story's summary on another.
    """
    echo = _words(r.get("t"))
    try:
        a = batch[int(r["i"])]
    except (KeyError, ValueError, IndexError, TypeError):
        a = None
    if not echo:
        return a  # model ignored "t": trust the index
    def ok(x):
        w = _words(x["title"], len(echo))
        return sum(e == f for e, f in zip(echo, w)) >= max(1, len(echo) - 1)
    if a is not None and ok(a):
        return a
    return next((x for x in batch if ok(x)), None)


def classify_with_llm(articles, config):
    system = SYSTEM_PROMPT.format(reader=_reader(config), topics=_topics_block(config))
    size = config["llm"]["batch_size"]
    names = {t["name"] for t in config["topics"]}

    models = resolve_model(config)
    if not models:
        classify_with_keywords(articles, config)
        return
    config["llm"]["model"] = models.pop(0)
    print(f"  model: {config['llm']['model']}")

    for start in range(0, len(articles), size):
        batch = articles[start:start + size]
        # The feed's topic is a strong hint ("market" in an AI newsletter isn't stocks news).
        lines = [f"{i}. {a['title']} ({a['source']}"
                 + (f"; from a {a['hint_topic']} feed" if a.get("hint_topic") else "")
                 + f") — {a['snippet'][:300]}"
                 for i, a in enumerate(batch)]
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": "\n".join(lines)}]
        result = None
        while True:
            try:
                result = _call_llm(config, msgs)
                break
            except ModelGone as gone:
                if not models:
                    LAST_ERROR["msg"] = f"model {gone} not found and no fallback left"
                    print("  ! " + LAST_ERROR["msg"])
                    break
                config["llm"]["model"] = models.pop(0)
                print(f"  ! {gone} gone, switching to {config['llm']['model']}")
        for r in (result or {}).get("results", []):
            a = _match(batch, r) if isinstance(r, dict) else None
            if a is None or a.get("by") == "ai":
                continue  # unmatched, or this headline already got its result
            try:
                score = max(0, min(10, int(r.get("score", 0))))
            except (ValueError, TypeError):
                continue
            a["topic"] = r.get("topic") if r.get("topic") in names else "Other"
            a["score"] = score
            a["summary"] = str(r.get("summary") or "")[:220]
            a["why"] = str(r.get("why") or "")[:120] if score >= 5 else ""
            a["tags"] = _clean_tags(r.get("tags"))
            try:
                a["wow"] = max(0, min(10, int(r.get("wow", 0))))
            except (ValueError, TypeError):
                a["wow"] = 0
            a["by"] = "ai"
        print(f"  classified {start + len(batch)}/{len(articles)}")
        time.sleep(config["llm"]["pause_seconds"])

    # Anything the LLM skipped falls back to keywords.
    leftovers = [a for a in articles if "score" not in a]
    classify_with_keywords(leftovers, config)


SUMMARY_PROMPT = """You write news summaries for {reader}.
Each numbered item has a HEADLINE and TEXT taken from the article itself.

summary: max 30 words. ONLY information that is NOT already in the headline: what exactly
         happened, how it works, numbers, who is affected, what the reader should do.
         NEVER restate or reword the headline. Plain words; explain jargon briefly.
         If the text adds nothing beyond the headline, return "".
why:     max 14 words, why THIS reader should care (or "").

Reply with JSON only:
{{"results": [{{"i": 0, "t": "<first 4 words of the headline>", "summary": "...", "why": "..."}}]}}"""


def deep_summaries(articles, texts, config, batch_size=6):
    """Second pass for the stories that matter: re-summarise from the article's own text."""
    todo = [a for a in articles if a["id"] in texts]
    done = 0
    for start in range(0, len(todo), batch_size):
        batch = todo[start:start + batch_size]
        lines = [f"{i}. HEADLINE: {a['title']}\n   TEXT: {texts[a['id']][:1200]}" for i, a in enumerate(batch)]
        try:
            result = _call_llm(config, [
                {"role": "system", "content": SUMMARY_PROMPT.format(reader=_reader(config))},
                {"role": "user", "content": "\n\n".join(lines)},
            ])
        except ModelGone:
            break
        seen = set()
        for r in (result or {}).get("results", []):
            a = _match(batch, r) if isinstance(r, dict) else None
            if a is None or a["id"] in seen:
                continue
            seen.add(a["id"])
            summary = str(r.get("summary") or "").strip()[:240]
            if summary:
                a["summary"] = summary
                done += 1
            why = str(r.get("why") or "").strip()[:120]
            if why:
                a["why"] = why
    return done


def classify_with_keywords(articles, config):
    """No API key? Still works: score = number of keyword hits, summary = feed snippet."""
    for a in articles:
        text = (a["title"] + " " + a["snippet"]).lower()
        best, hits = a.get("hint_topic", "Other"), 0
        for t in config["topics"]:
            n = sum(k in text for k in t["keywords"])
            if n > hits:
                best, hits = t["name"], n
        a["topic"] = best
        a["score"] = min(7, 4 + hits)  # keyword mode never triggers notifications
        snippet = a["snippet"]
        # Google News snippets are just "headline publisher": useless as a summary
        a["summary"] = "" if snippet.startswith(a["title"][:40]) else snippet[:200]
        a["why"] = ""
        a["tags"] = []
        a["wow"] = 0
        a["by"] = "keywords"


def classify(articles, config):
    if not articles:
        return
    if os.environ.get("LLM_API_KEY"):
        classify_with_llm(articles, config)
    else:
        print("  no LLM_API_KEY set -> keyword mode")
        classify_with_keywords(articles, config)


def wow_scores(articles, config, batch_size=40):
    """Cheap titles-only pass that adds a `wow` score (used to backfill stored stories)."""
    done = 0
    for start in range(0, len(articles), batch_size):
        batch = articles[start:start + batch_size]
        lines = [f"{i}. {a['title']}" for i, a in enumerate(batch)]
        try:
            result = _call_llm(config, [{"role": "system", "content": WOW_PROMPT},
                                        {"role": "user", "content": "\n".join(lines)}])
        except ModelGone:
            break
        for r in (result or {}).get("results", []):
            a = _match(batch, r) if isinstance(r, dict) else None
            if a is None:
                continue
            try:
                a["wow"] = max(0, min(10, int(r.get("wow", 0))))
                done += 1
            except (ValueError, TypeError):
                pass
        print(f"  wow {start + len(batch)}/{len(articles)}")
    return done


def briefing(articles, config, now_iso):
    """One extra LLM call: a 3-5 point brief of the best AI-scored stories of the last 24h."""
    if not os.environ.get("LLM_API_KEY"):
        return None
    top = sorted((a for a in articles if a.get("by") == "ai" and a["score"] >= 6),
                 key=lambda a: (a["score"], a["published"]), reverse=True)[:15]
    if len(top) < 2:
        return None
    lines = [f"{i}. [{a['topic']} {a['score']}] {a['title']} — {a.get('summary', '')}"
             for i, a in enumerate(top)]
    try:
        result = _call_llm(config, [
            {"role": "system", "content": BRIEF_PROMPT.format(reader=_reader(config))},
            {"role": "user", "content": "\n".join(lines)},
        ])
    except ModelGone:
        result = None
    if not result:
        return None
    points = []
    for p in result.get("points", [])[:5]:
        try:
            ref = top[int(p.get("ref"))]["id"]
        except (TypeError, ValueError, IndexError):
            ref = None
        text = str(p.get("text") or "").strip()[:220]
        if text:
            points.append({"text": text, "id": ref})
    threat = str(result.get("threat", "")).lower()
    return {
        "generated": now_iso,
        "model": config["llm"]["model"],
        "headline": str(result.get("headline") or "")[:140],
        "points": points,
        "threat": threat if threat in {"low", "guarded", "elevated", "high", "severe"} else "guarded",
        "threat_reason": str(result.get("threat_reason") or "")[:140],
        "based_on": len(top),
    }
