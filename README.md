# newsdex — AI-filtered niche news in a terminal

Pulls news only from hand-picked niche RSS feeds (BleepingComputer, Krebs, CTFtime, Arch Linux news, LWN, Simon Willison, Hacker News, Mint/ET Markets, The Hindu, …), has an LLM
score every headline 0–10 against **your** topics, shows them in an installable
web app, and pushes only the important ones to your phone.

```
GitHub Actions (every 30 min, free)
  RSS feeds → dedupe → keyword pre-filter → LLM scores 0-10 → docs/data/news.json
                                                                  │
                                              ┌───────────────────┴──────────────┐
                                     GitHub Pages app (docs/)          score ≥ 8 → Web Push
                                     feed · saved · 👍/👎 · offline       (+ optional ntfy)
```

**Cost: ₹0.** No credit card anywhere (Groq free tier, GitHub Actions, GitHub Pages).

## Features
- Terminal UI: 4 colorschemes, CRT effect, vim keys, AI briefing + threat level, trending tags
- Topic tabs, importance filter, search, per-device topic hiding, NEW badges
- Save stories, share, 👍/👎 feedback (exported as JSON → future training data)
- Installable PWA: home-screen icon, works offline, own push notifications
- Web Push implemented from scratch (`fetcher/webpush.py`, RFC 8291 + 8292) —
  verified against the RFC's official test vector
- Keyword fallback if no LLM key

---

## Setup (~15 min)

### 1. Repo
Create a **public** repo (free Pages needs public), push this folder.

### 2. Secrets
Repo → *Settings → Secrets and variables → Actions → New repository secret*

| Secret | Value | How to get it |
|---|---|---|
| `LLM_API_KEY` | `gsk_...` | https://console.groq.com → sign in with Google/GitHub → API Keys → Create |
| `VAPID_PUBLIC_KEY` | long string | run `python fetcher/gen_vapid.py` on your laptop* |
| `VAPID_PRIVATE_KEY` | short string | same command — **never commit this** |
| `PUSH_SUBSCRIPTIONS` | `[{...}]` | from the app, step 5 |
| `NTFY_TOPIC` *(optional)* | random name | backup channel via the ntfy app |

\* needs `cryptography`: `sudo pacman -S python-cryptography` (Arch) or
`pip install cryptography` in a venv.

### 3. Turn on Pages + permissions
- *Settings → Pages → Deploy from a branch → `main` / `/docs`*
- *Settings → Actions → General → Workflow permissions → Read and write*

### 4. First run
*Actions → Fetch news → Run workflow.* After ~1 min the app is live at
`https://<username>.github.io/<repo>/`

### 5. Phone
1. Open the site in **Chrome (Android)** or **Safari (iPhone)**.
2. Install it: Settings tab → *Install* (Android) or Share → *Add to Home Screen* (iPhone).
3. Open the installed app → Settings → **Enable notifications** → **Send test**.
4. Tap **Copy subscription** and paste it as the `PUSH_SUBSCRIPTIONS` secret.

Several devices? Merge them into one list: `[{...phone...}, {...laptop...}]`.
If a device stops getting pushes, the Action log says "subscription expired" —
copy it again from that device.

> iPhone needs iOS 16.4+, and push only works from the installed Home Screen app.

---

## Add your own feeds (no code)
**In the app:** *config → # sources*. Paste a feed URL, pick a topic (or make a new one and
say what you want from it: the AI scores against that), optionally:
- **only_if**: keep only stories mentioning one of these words (e.g. `tirunelveli, nellai`)
- **slow blog**: keep posts up to 7 days old instead of 48h

Each feed shows its health after the next run: `✓ working · 12 items`, `✗ HTTP 403`, or
`waiting for the next fetch run`. Built-in feeds are listed underneath, so you can see what's covered.

Saving needs a one-time connection, because the site is static and the feed list lives in the repo
(`docs/data/custom_feeds.json`):
1. GitHub → *Settings → Developer settings → Fine-grained tokens → Generate new token*
   (the link in the app pre-fills it).
2. *Repository access → Only select repositories →* this repo.
   *Permissions → Repository → Contents: Read and write.* Nothing else.
3. Paste it in *config → # sources → save to github → connect*.

The token stays in that browser's storage only. Every add/remove is a commit to
`custom_feeds.json`, and that commit starts a fetch run straight away (≈2 min until stories show).
*forget token* removes it from the device; revoke it on GitHub any time.

**From a terminal:**
```bash
python fetcher/feeds.py check  https://example.com/feed.xml            # does it parse?
python fetcher/feeds.py add    https://example.com/feed.xml --topic dev [--name "Example"] [--slow] [--only "rust, cargo"]
python fetcher/feeds.py add    https://f1.example/rss --topic "Formula 1" --describe "Race results, team news"
python fetcher/feeds.py list
python fetcher/feeds.py remove https://example.com/feed.xml
```
Then commit + push `docs/data/custom_feeds.json`.

## Customise — everything is in `config.json`
- `topics[].describe` — what the LLM reads. Say what you *don't* want too.
- `topics[].feeds` — direct RSS/Atom feeds for that topic (best: real links, thumbnails, fast).
  Per-feed options: `max_age_hours` (let slow blogs like Arch news / CTFtime keep older posts) and
  `keyword_filter: true` (keep only items matching the topic's keywords — used to pull Tirunelveli
  stories out of The Hindu's Tamil Nadu + Madurai feeds).
- `topics[].queries` — Google News searches for that topic (use for local news no feed covers).
- `topics[].short` — short tab label in the app (`sec`, `linux`, …).
- `topics[].home` — how the topic competes for the curated **home** page:
  `{"min_score": 7, "max": 4}` = only stories scoring 7+, at most 4 of them (last 3 days).
  `"section": true` puts the topic in its own block instead (used for **World**:
  only history-book events). Filter → `--everything` turns curation off.
- `topics[].keywords` — pre-filter for broad feeds (Hacker News) + keyword fallback scoring.
- `general_feeds` — broad feeds that get keyword pre-filtered first.
- `reader` — one line about you; the LLM uses it to judge "why it matters".
- `max_classify_per_run` / `og_image_lookups_per_run` — keep free-tier rate limits happy.
- `notify_min_score` — raise to 9 if you get too many pings.
- `llm.model` — if Groq retires it, pick another from https://console.groq.com/docs/models

After editing `docs/` files, bump `VERSION` in `docs/sw.js` so installed apps update.

## Run locally
Put your Groq key in a `.env` file in the project root (it's gitignored, never commit it):
```
LLM_API_KEY=gsk_...
```
```bash
python fetcher/main.py                    # reads .env automatically
cd docs && python -m http.server 8000     # http://localhost:8000
```

## Changed your topics or rules?
`python fetcher/rescore.py` re-scores every stored story with the current `config.json`.
`python fetcher/rescore.py --summaries` only rewrites summaries (from the article text) for stories scoring 6+.
`python fetcher/rescore.py --wow` adds the cheap "wow" (surprising/impressive) score to stored stories.

## Make your own newsdex
Want it with **your** topics? Everyone runs their own copy — free, no card, no shared keys.

1. Fork this repo on GitHub (or "Use this template").
2. Edit `config.json`:
   - `app.owner` → your name (shows as `you@newsdex` in the app)
   - `reader` → one line about you (the AI uses it to decide what matters *to you*)
   - `topics` → keep, delete or add. Each topic needs `name`, `short`, `describe`
     (what's important and what's noise), `feeds` (RSS URLs) and `keywords`.
3. Get a free Groq key at console.groq.com → add it as the `LLM_API_KEY` repo secret.
4. Settings → Pages → deploy from `main` / `/docs`; Settings → Actions → General →
   "Read and write permissions".
5. Actions → Fetch news → Run workflow. Open `https://<you>.github.io/<repo>/`.

Just want to read someone's newsdex? Open their link and use **config → # topics**
to hide what you don't care about (stored on your device only).

Finding RSS feeds: most blogs have `/feed`, `/rss` or `/atom.xml`; Substack is
`<name>.substack.com/feed`; any YouTube channel is
`youtube.com/feeds/videos.xml?channel_id=<id>`.

## Project map
```
config.json              your topics, feeds, thresholds
fetcher/main.py          pipeline: fetch → dedupe → classify → save → notify
fetcher/sources.py       RSS + Atom parsing (stdlib only)
fetcher/classify.py      LLM scoring (OpenAI-compatible API) + keyword fallback
fetcher/webpush.py       Web Push encryption + VAPID, from scratch
fetcher/notify.py        sends Web Push + ntfy
fetcher/gen_vapid.py     one-time key generator
docs/                    the app (GitHub Pages): index.html, style.css, app.js, sw.js
.github/workflows/       the 30-min cron job
```

## Next idea
Export your 👍/👎 (Settings → Export JSON), train a small classifier
(TF-IDF + logistic regression, or sentence embeddings), and use it to re-rank
the LLM's scores to *your* taste.
