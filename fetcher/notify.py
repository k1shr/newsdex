"""Step 5: NOTIFY — push the important stories to your phone.

Two channels, use either or both:
  * Web Push  -> notifications from your own installed Newsdex app (needs VAPID_* + PUSH_SUBSCRIPTIONS secrets)
  * ntfy.sh   -> backup channel via the ntfy app (needs NTFY_TOPIC secret)
"""
import json
import os
import urllib.request


def send_ntfy(article, site_url):
    topic = os.environ.get("NTFY_TOPIC")
    if not topic:
        return False
    body = (article.get("summary") or article["title"]).encode()
    headers = {
        # HTTP headers must be latin-1, so strip anything fancy from the title
        "Title": f"[{article['topic']}] {article['title']}"[:150]
                 .encode("latin-1", "ignore").decode("latin-1"),
        "Click": article["link"],
        "Priority": "high" if article["score"] >= 9 else "default",
        "Tags": "newspaper",
    }
    if site_url:
        headers["Actions"] = f"view, Open Newsdex, {site_url}"
    req = urllib.request.Request(f"https://ntfy.sh/{topic}", data=body, headers=headers)
    try:
        urllib.request.urlopen(req, timeout=15)
        return True
    except Exception as e:
        print(f"  ntfy failed: {e}")
        return False


def load_subscriptions():
    raw = os.environ.get("PUSH_SUBSCRIPTIONS", "").strip()
    if not raw:
        return []
    try:
        subs = json.loads(raw)
    except json.JSONDecodeError:
        print("  PUSH_SUBSCRIPTIONS is not valid JSON — paste exactly what the app's Copy button gives")
        return []
    return subs if isinstance(subs, list) else [subs]


def send_webpush(articles, site_url):
    subs = load_subscriptions()
    priv = os.environ.get("VAPID_PRIVATE_KEY")
    if not subs or not priv or not articles:
        return 0
    try:
        import webpush
    except ImportError:
        print("  `cryptography` not installed — skipping web push")
        return 0

    subject = site_url or "mailto:news-bot@users.noreply.github.com"
    sent = 0
    for a in articles:
        payload = {
            "title": f"{a['topic']} · {a['title']}"[:120],
            "body": a.get("summary") or a.get("source", ""),
            "url": a["link"],
            "tag": a["id"],
            "score": a["score"],
        }
        for i, sub in enumerate(subs):
            try:
                status = webpush.send(sub, payload, priv, subject, urgent=a["score"] >= 9)
            except Exception as e:
                print(f"  push to device {i} failed: {e}")
                continue
            if status in (404, 410):
                print(f"  device {i}: subscription expired — re-copy it from the app's Settings")
            elif 200 <= status < 300:
                sent += 1
    return sent
