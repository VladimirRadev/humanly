# Humanly: Real or AI?

**A 2-minute daily game where Pioneers (Pi users) decide whether 10 short texts were written by a person or by an AI,
and a 1 Pi "Human Check" where 20 Pioneers judge how human your own writing reads.**

Built for Pi Next (Pi Network hackathon, 2026). Demo video (2:49): https://youtu.be/2QNALzPjwew

Live: https://humanly-game.netlify.app (the daily round, streaks
and Human Checks need Pi sign-in in the Pi Browser; the welcome page and a 3-text sample round work in any browser).

| Welcome | Play | Feedback | Result | Human Check | Human Index |
|---|---|---|---|---|---|
| ![Welcome](docs/screenshots/1-welcome.png) | ![Play](docs/screenshots/2-play.png) | ![Feedback](docs/screenshots/3-feedback.png) | ![Result](docs/screenshots/4-result.png) | ![Human Check](docs/screenshots/5-human-check.png) | ![Human Index](docs/screenshots/6-human-index.png) |

## Why it exists

AI writing is everywhere, and people now worry that their own posts, bios and cover letters "sound like a bot".
Pi has something no other network has at this scale: one account per person and, by Pi's count, more than 18 million
identity-verified (KYC) Pioneers. Humanly turns that crowd of real people into two
things people use:

1. **A daily game (free).** Every day at 00:00 UTC every player gets the same 10 texts: real answers people wrote
   on Stack Exchange and Wikipedia before ChatGPT existed, mixed with AI answers to the same questions at the same
   length. Decide "Human" or "AI", see the truth, the original author, and how many Pioneers got it right.
   Streaks, a score ring, "better than X% of Pioneers today", and a share card bring players back.
2. **Human Check (1 Pi).** Paste 60 to 600 characters of your own text. After a safety check you pay 1 Pi; your text
   joins other players' bonus round and 20 Pioneers vote. You watch the votes arrive and compare them with
   how real human texts and AI texts were judged that week.

The **Human Index** page publishes how well Pioneers tell human writing from AI writing, day by day.

## Judges' guide: criterion by criterion

| Pi Next criterion | Where to see it |
|---|---|
| Mainnet Listing Guidelines | Pi Authentication only (no other login); Pi payments only; no external links (sources are shown as plain text); minimal data (Pi uid, username, answers, Human Check texts); privacy policy and terms pages (`#/privacy`, `#/terms`); domain does not start with "pi"; no Pi logo or colours. |
| Pi utility and ecosystem fit | Real people are the product: every vote and every Human Index answer is tied to one Pi account, on a network built on one account per person and KYC. The app sells a service for Pi (user-to-app payments); it never needs app-to-user payouts. |
| Technical completeness and innovation | Full U2A payment flow with server-side approval and completion, recovery of lost completions, idempotent callbacks; per-day deterministic rounds; percentile and weekly baselines; 29 automated tests including an end-to-end run in headless Chrome with a mock Pi SDK. |
| UI/UX, accessibility, navigation | One-thumb play with the answer bar pinned to the bottom, keyboard play (H, A, N), screen-reader announcements and focus management, text size and easy-read font toggles, WCAG AA colours, reduced motion, light and dark themes. |
| Long-term utility | AI text keeps growing, so "does this read human?" keeps its value; the content bank holds 220 question pairs (217 in the daily rounds: a 42-day cycle in which no text repeats, then a reshuffle) and grows with new pairs. |
| Uniqueness | No "human or AI" game or paid human-judgment check exists in the Pi app directory (checked on 8 Dec 2026 against 293 Pi Next entries and the Mainnet listing). |
| Return use (judges "look at whether users return") | Same 10 texts for everyone each day, streaks, a countdown to the next round, "better than X%", a share card, and Human Checks whose votes arrive over time. |

## How Pi is used

- **Sign-in:** `Pi.authenticate(['username', 'payments'], onIncompletePaymentFound)`; the server verifies the access
  token with `GET https://api.minepi.com/v2/me` and issues its own short-lived signed session (HMAC-SHA256, 24 h),
  sent as a Bearer header (no cookies, so it works inside the Pi Browser frame).
- **Payments (user to app):** `Pi.createPayment({ amount: 1, memo: 'Human Check', metadata: { checkId } })`.
  `onReadyForServerApproval`: the server reads the payment from the Pi Platform API and checks owner, amount, memo,
  direction, check id and cancellation before `POST /v2/payments/{id}/approve`. `onReadyForServerCompletion`: the
  server checks the txid against Pi's own record before `POST /v2/payments/{id}/complete`; the check goes live only
  after Pi answers 200. A payment Pi completed but whose answer was lost is recovered from Pi's record, so no user
  pays twice for one check. `onIncompletePaymentFound` payments are finished after sign-in, only for their owner.
- **Share:** `Pi.openShareDialog` in the Pi Browser; copy to clipboard elsewhere.
- **PiNet:** visitors without Pi can read the welcome page and play the 3-text sample; Pi sign-in starts only at the
  daily round, as the PiNet guide recommends.

## Content and licences

- 165 human answers from eight Stack Exchange sites (Seasoned Advice, Travel, Gardening & Landscaping, Pets,
  Bicycles, Personal Finance & Money, The Great Outdoors, Home Improvement), written before 2020 and last edited
  before November 2022, each under the CC BY-SA licence its author published it with.
- 55 Wikipedia article introductions by Wikipedia contributors (CC BY-SA 3.0), via the HC3 corpus (Guo et al. 2023).
- 220 AI answers to the same questions, length-matched (mean difference 3 words), generated in December 2026 by free
  OpenRouter models named on each item.
- Every item in `data/bank.json` records its source, licence, author credit, original URL, model and date; the
  player sees the author, licence and original address after answering. Full notice: `data/NOTICE`.
- Topics that could offend part of a worldwide audience (religion, politics, alcohol, pork, weapons and similar) and
  answers that refer to the Q&A site itself are filtered out. Rebuild: `scripts/fetch-stackexchange.mjs`, then
  `scripts/build-bank.mjs` (resumable, respects the free-model daily limit).

## Security

- Content-Security-Policy (`public/_headers`): scripts only from this site and `sdk.minepi.com`; connections only to
  this site and Pi hosts; framing only by Pi hosts; no inline scripts or styles; plus `nosniff`, a referrer policy and
  a permissions policy. The end-to-end test runs under the same policy and fails on any violation.
- Everything the server trusts about a payment comes from the Pi Platform API, never from the client.
- Player texts are always rendered with `textContent`; Human Check texts pass a blocklist and an AI moderation call
  before any payment, and the moderation prompt fences the text so it cannot give instructions.
- Secrets only from environment variables: `PI_API_KEY`, `SESSION_SECRET`, `OPENROUTER_API_KEY`.

## Run it

```bash
npm install
npm run dev        # http://localhost:8888 with a mock Pi SDK and a mock Pi Platform API (localhost only)
npm test           # 29 tests: payments, sessions, game rules, moderation, API, end-to-end in headless Chrome
```

Open `http://localhost:8888/?mockUser=alice` and `?mockUser=bob` in two tabs to play as two users. The mock is
served only by the local dev server; production serves the real Pi SDK.

Deploy (Netlify): publish `public/`, functions in `netlify/functions/`, storage in Netlify Blobs. Set `PI_API_KEY`
(Pi Developer Portal), `SESSION_SECRET` (32+ random characters) and `OPENROUTER_API_KEY` (moderation).

## Architecture

```
public/            static front end, plain JS modules, no build step (42 KB in total)
  app.js           views: welcome, sample, play, result, Human Check, Human Index, about/privacy/terms
  i18n.js          every UI string
  _headers         CSP and security headers
netlify/functions/api.mjs   the whole back end: /api/login, /today, /answer, /sample, /stats, /checks, /bonus,
                            /vote, /payments/approve, /payments/complete, /payments/incomplete
lib/               game rules (daily selection, scoring, streaks), session signing, moderation
data/bank.json     440 texts (220 human / AI pairs) with source, licence, credit, URL, model, date
dev/               local server, mock Pi SDK, fake Pi Platform API, local Blobs
test/              node:test suites and the Chrome end-to-end test
```

## Limits and next steps

- Human Checks need enough daily players to reach 20 votes quickly; every paid check is guaranteed a slot in each
  player's bonus round, and the owner sees votes as they arrive.
- Next: Pi Notification Center reminders for the daily round and for finished checks, private leagues with friends,
  more languages for the interface, and new content pairs every month.

## Licence

Code: MIT. Content bank: see `data/NOTICE` (CC BY-SA; each item names its own licence).

Author: Vladimir Radev (neymaradev@gmail.com).
