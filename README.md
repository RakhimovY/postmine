<p align="center">
  <img src="public/brand/tunnel-light/lockup-render.jpg" alt="PostMine" width="360">
</p>

<h3 align="center">Grow your X faster.</h3>

<p align="center">
  Sign in with X and start writing. PostMine drafts from your own posts and your About me,<br>
  and helps you write, schedule and publish X posts and threads in one composer,<br>
  reply to people in Mentions and Feeds, and see how your posts perform.
</p>

<p align="center">
  <a href="https://postmine.tech"><b>postmine.tech</b></a> &nbsp;·&nbsp;
  <a href="#the-growth-engine">Growth engine</a> &nbsp;·&nbsp;
  <a href="#the-publishing-engine">Publishing</a> &nbsp;·&nbsp;
  <a href="#supported-platforms">Platforms</a> &nbsp;·&nbsp;
  <a href="#local-self-host-configuration"><b>Run locally</b></a> &nbsp;·&nbsp;
  <a href="#local-development">Setup</a>
</p>

<p align="center">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-050608.svg">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6.svg">
</p>

---

**PostMine** is an X growth copilot for solo founders. It helps you write and schedule X posts and threads in one composer and draft inline replies to people in Mentions and Feeds. You stay the editor: nothing publishes without your approval or your schedule.

Live at **[postmine.tech](https://postmine.tech)**. Sign in with X and start with no card.

> **Platform status.** X is the only connected publishing integration. PostMine does not connect a Threads account or publish through Meta's API. Bluesky is planned next.

## The growth engine

Sign in with X and the workspace is yours. PostMine drafts from your own posts, your About me and the creators you choose.

- **X Analytics.** Analytics and the Home weekly block read your connected account's stored posts, public counters and follower observations. Choose Today through All time, inspect publication-day charts and posts, and search. Missing history stays unknown or a gap. Import an X account_overview CSV for past days, and export the daily statistics as CSV. An imported X daily export is shown separately, never merged into tracked post totals or ranking.
- **Jev Post Audit.** A free audit of an X profile's latest public posts at `/twitter-roast`: enter a handle and Jev gives each post a verdict such as PASS or SLOP and scores the profile. No sign-up needed.
- **X Circle.** A free picture of the people an X account talks with most at `/x-circle`: enter a handle and get up to 50 avatars with their @handles, ready to copy, download, or post on X with them tagged. Each drawn circle gets a share link (`/x-circle?c=<id>`) that opens it straight away; saved circles' public handles, names and profile photo links are saved for 90 days and deleted automatically within a day after that. No sign-up needed.

## The publishing engine

- **Composer.** Create a post opens the composer beside any page: a push drawer on desktop, fullscreen on demand, and a full-screen layout on phones. Write a post or a thread with a per-part X character count, bold and italic Unicode styling, emoji, polls and disclosures; every edit saves to Drafts automatically. Each part takes up to four photos (the system picker; JPEG, PNG, WebP, HEIC or HEIF) shown in X's layouts, reordered by dragging and cropped to Original, Free, 1:1, 16:9 or 4:5, or one GIF chosen from KLIPY search (never both, and never with a poll). "Improve writing with AI" and the "Rewrite with AI ⌘K" selection tip rewrite a part or a selection with presets or your own instruction, shown as a diff to Accept or Reject. Schedule to the next free slot or a time you pick, or publish after a review that asks for a second click. Drafts, Scheduled and Sent keep every post, with Select mode for bulk delete and bulk reschedule. If X publishes a thread only in part, the post stays locked with Retry publish, Reuse as new draft and Delete.
- **Mentions.** Incoming mentions and replies use the same inline reply editor as Feeds. Filter loaded cards by engagement, followers or verified evidence; switch the server source, Hide replied and Top/Latest; hide an account or clear skips. Native-eligible targets send your reviewed text and one normalized photo through PostMine; other targets open X's reply window and keep the draft. Generate, Improve, AI settings, emoji and media stay in the card.
- **Feeds.** Under Engage, Feeds shows fresh X posts from your topic feeds (up to five keywords, or the onboarding presets) and people feeds (your followers, the accounts you follow, the people who reply to you, or a public X list), ranked Top or Latest with exclude-topic filters and Hide replied, loaded as you scroll. Paste an X post link to pull in one post. Its shared reply editor uses server-selected native send where allowed and X intent otherwise; an intent handoff is not a sent reply.
- **Phone shell.** A fixed bottom bar (Home, Queue, a centre Create a post button, Context, More), where More opens the full sidebar as a drawer. The composer opens full screen; Mentions keeps its compact toolbar and inline reply cards, without a reply Chat bottom sheet.
- **Tone of voice.** Reply drafts follow the Style Guide in Context, built from your recent X posts or written by you. Your edits win over a re-generated Style Guide.
- **Schedule or post now.** A Vercel Cron status machine flips scheduled X targets atomically every minute, with an Upstash Redis lock so a target is never published twice.
- **Independent retry.** A failed X target retries without changing a target that already succeeded.
- **Token health.** Connected X credentials refresh before expiry when a refresh token is available; failures surface through the existing action and alert paths.
- **X specifics.** Premium is detected for the 25K limit. Legacy/adapt payloads route body URLs to the first reply; a reviewed composer or native reply keeps its exact text. The product link sits behind the server-only `PRODUCT_LINK_ENABLED` switch, off by default: while it is off no Post offers Add link, previews and Calendar show no product-link reply, and publishing sends no product-link reply, including for a Post that had the link selected earlier. Source-link and first-comment replies are unaffected. With the switch on, the selected product URL goes out as a separate first reply.
- **Private Post photos and product links.** Up to four still photos per post part, picked with the system picker as JPEG, PNG, WebP, HEIC or HEIF, each at most 5,000,000 bytes and 40,000,000 decoded pixels; they are normalized to JPEG, PNG or WebP in owner/project-scoped private storage. A crop uploads the cropped photo in place of the original, which stays until the crop is ready. There is no intermediate photo library. While `PRODUCT_LINK_ENABLED` is on, each Post also keeps one Add/Remove product-link choice using that project's trusted URL. Confirm the exact text, ordered photos, alt text, connected X account and, with the switch on, the optional link reply before publication.

## How it works

- **Sign in with X.** Onboarding opens first: pick the posts you would be proud to have written, check the About me PostMine drafted from your posts, and choose up to three creators. Then Home opens.
- **Review X access.** Account settings (General) shows your X connection status and timezone.
- **Write.** Create a post opens the composer, and Mentions and Feeds draft replies inline. Improve writing with AI rewrites a part or a selection for you to accept or reject.
- **Approve and grow.** You edit and approve the saved Post - text, photos and, when enabled, the product link - before publishing it now or scheduling it; scheduled posts live in Queue. Nothing publishes without your approval.

## Plans

| | Free | Starter | Pro | Ultra |
| --- | --- | --- | --- | --- |
| Price and allowances | Up to 500 AI credits · 60 posts · 60 replies | $29 per month · 900 AI credits · 250 posts · 250 replies | $49 per month · 1,800 AI credits · 500 posts · 500 replies | $99 to $1,649 per month · 4,000 to 100,000 AI credits (five steps) · 1,000 posts · 1,000 replies |
| Projects | 1 active project | 1 active project | 1 active project | 1 active project |

Start with 50 AI credits, then earn 50 more for each of nine first-step missions.

Monthly allowances refresh each subscription month. Unused monthly units do not roll over. Free credits do not expire, except for the one-time transition to the new plans.

At the launch of the new plans, previous unused Free balances are replaced with 50 AI credits, 60 posts and 60 replies. First-step missions start fresh. This is a one-time transition; profiles, drafts, posts and history stay.

Your already-paid legacy Pro access and allowances stay unchanged through the original paid period. At your first renewal into new Pro or lapse into Free, you receive the new one-time Free allocation of 50 AI credits, 60 posts and 60 replies, plus fresh first-step missions. Later renewals, purchases, cancellations or lapses do not repeat that allocation or reset mission progress.

Every plan includes one active project. Paid plans can buy AI-credit top-ups: 400 for $10, 1,000 for $25 or 2,000 for $50; top-up credits never expire. X availability and rate limits still apply.

Source loading and manual editing never spend AI credits. Generate a post costs 3 AI credits, generate a reply costs 2, and Improve or Rewrite costs 1, 2 or 3, selected before generation. Publishing and native replies use separate allowances; an AI balance of zero does not by itself block a prepared post when its publishing allowance is available.

No card is required to start. Starter: $29/month (900 AI credits, 250 posts, 250 replies); Pro: $49/month (1,800 AI credits, 500 posts, 500 replies); Ultra: $99 to $1,649/month (4,000 to 100,000 AI credits, 1,000 posts and 1,000 replies). Yearly plans cost 10x the monthly price (two months free); new payers get 50% off their first month on monthly plans.

## Supported platforms

| Platform | Connection | Status | Notes |
| --- | --- | --- | --- |
| X (Twitter) | OAuth 2.0 + PKCE | **Live** (publishing) | 280 chars (25K with Premium), threads, source links in first reply (product link reply off by default) |
| Bluesky | - | Roadmap | Text-first posting target planned next |


## Tech stack

| Area | Choice |
| --- | --- |
| Framework | Next.js 16 (App Router, React 19), TypeScript |
| Auth · DB · Storage | Supabase (Postgres + RLS, X OAuth, Storage) |
| Billing | Polar (subscriptions, webhooks) |
| AI | Vercel AI SDK through one LLM router: OpenAI `gpt-6-luna` (Responses API, reasoning effort low) primary, one retry on a fast transient failure, then direct Google `gemini-3.8-flash` (thinking low) cross-provider fallback |
| Scheduling | Vercel Cron + Postgres status machine + Upstash Redis lock |
| Email | Resend (transactional + inbound support routing) |
| Analytics | Vercel Web Analytics + Speed Insights, plus PostHog (EU) product analytics + full (unmasked) session replay, consent-gated, passwords excluded |
| i18n | `next-intl` (English only) |
| Testing | Vitest (unit + RLS), Playwright (e2e) |
| Styling | Tailwind CSS v4 |
| Hosting | Vercel |

## Local self-host configuration

Use a clean checkout with Node.js 22, pnpm 10.28.0, Docker Engine 28 or newer, and Compose v2
that supports `!reset`. Use a local Docker context and keep ports 3004 and 54364 free. From the
repository root, run this one-line command yourself or give it to an agent:

`pnpm install --frozen-lockfile && pnpm selfhost:setup && pnpm selfhost:compose build web && pnpm selfhost:up`

> Run only that command from the project root using local Docker. Report the local address or a short error with private details removed. Do not open configuration files, ask for credentials, sign in, or approve spending.

When `web` is healthy, open [local PostMine](http://localhost:3004). The containers and the
synthetic example below start without provider keys. The homepage's **Try without API keys**
opens [hosted PostMine](https://postmine.tech) in the same tab, with a separate workspace.
For a [trusted prebuilt image](docs/self-hosting.md#reuse-a-versioned-image) built from the same
revision and architecture, the operator guide explains how to load it instead of building.

Open [X Circle](http://localhost:3004/en/x-circle) without entering a handle and scroll to
**Example circle**. It shows invented accounts as a read-only example and creates no saved draft.
To connect an X account, choose **Connect X** and follow the [local X app setup](docs/self-hosting.md#optional-local-x-app).
Local X reads require a separately configured paid provider. There is no free local read source,
and an account without a saved source must choose one before onboarding or dashboard access.
Choose **Sign out** if you do not want to enable paid reads. The [operator guide](docs/self-hosting.md#optional-x-data-key)
covers provider setup and limits.

After you can access the workspace, choose **Create a post**, write in **Compose**, then choose
**Draft**. Edits autosave to **Drafts**, where you can reopen the draft. Local X publishing is off by default.
[Enable real posts, replies and scheduling](docs/self-hosting.md#publishing-to-x)
with your own X app. Review older due posts first. The next `pnpm selfhost:jobs`
publish tick can send them immediately. To continue editing in Chrome, use
the [extension guide](extension/README.md#build-and-load).

Once you can open the local workspace, go to **Account > MCP**, choose **Create key**, enter a **Key name** and leave **Allow write access** off. Create the key and copy it while it is visible. In an MCP client on the same computer, set the HTTP endpoint to `http://localhost:3004/api/mcp` and the header to `Authorization: Bearer <key>`. Replace `<key>` privately in the client. Keep the key out of chat and Git.

For [general AI and GIF search](docs/self-hosting.md#general-ai-and-gif-search), configure separate server model keys and a public KLIPY browser key. Opening Home or preparing drafts can spend provider credits even without [local jobs](docs/local-jobs.md).

Optional [Chat](docs/self-hosting.md#chat-with-your-own-provider)
and [Soniox dictation](docs/self-hosting.md#dictation-with-soniox) need their own provider keys.
X queries and public IDs go to the separate data provider, Chat prompts go to the selected model
provider, and dictation audio goes to Soniox, so each provider may charge you.

To pause, stop any
external jobs first, then run `pnpm selfhost:compose stop -t 60`. Resume with
`pnpm selfhost:up` and preserve the volumes, `.env.selfhost.local` and
`extension/config.local.json`. The [self-hosting guide](docs/self-hosting.md) covers setup,
backups, updates and recovery.

## Local development

For a fresh installation, follow [Local self-host configuration](#local-self-host-configuration).
To run Supabase alone, use these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm selfhost:setup
pnpm selfhost:db
```

This distribution omits `supabase/seed.sql`. Compose replays the migrations itself.

To run the development server against an existing Supabase project, use Node.js 20.9+
and [pnpm](https://pnpm.io). Install dependencies if needed, then configure the project.

```bash
cp .env.example .env.local      # fill in the values documented inline
pnpm dev                        # http://localhost:3000
```

Run `pnpm build` and `pnpm start` for the production build. See [extension setup](extension/README.md).

## License

Copyright © 2026 Yerkebulan Rakhimov.

The original PostMine code in this distribution is licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (AGPL-3.0-only). Third-party materials retain their own terms. See [Third-party notices](THIRD_PARTY_NOTICES).
