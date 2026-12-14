<p align="center">
  <img src="public/brand/tunnel-light/lockup-render.jpg" alt="PostMine" width="360">
</p>

<h3 align="center">A free, open-source alternative to SuperX for X (Twitter)</h3>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
  <a href="#cloud-or-self-host">Cloud or self-host</a> &nbsp;·&nbsp;
  <a href="#developer-docs">Developer docs</a> &nbsp;·&nbsp;
  <a href="https://postmine.tech"><b>postmine.tech</b></a>
</p>

<p align="center">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-050608.svg">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6.svg">
</p>

---

**Start a thread in Chrome, finish it on the web, then schedule it from the same queue. Track performance or connect your AI agent through MCP.**

PostMine is free software with no PostMine subscription when you self-host it. Your provider costs are separate and come from the services you connect: TwitterAPI.io for reads, the official X API for author analysis, AI keys, and X's own API charges for your app. The hosted app at [postmine.tech](https://postmine.tech) has its own plans. You stay the editor: nothing publishes without your approval or your schedule.

## How people use it

- **Chrome.** Keep editing a draft in Chrome with the PostMine extension.
- **Write.** Open **Create a post** to draft in **Compose**. Drafts save as you type. For a line or a selection, **Improve writing with AI** suggests a rewrite, and you accept or reject it.
- **Schedule.** Pick the next free slot or a time. Scheduled posts wait in Queue until they are due.
- **Analyze.** X Analytics shows your stored posts and how they performed, by day, with search. Self-hosted, it needs TwitterAPI.io.
- **MCP.** Connect an MCP client on the same computer. A read-only key lets it view your workspace. A read and write key also lets it save drafts and preview Queue times.

## Quick start

Self-hosting needs a clean checkout, Node.js 22, pnpm 10.28.0, and Docker Engine 28 or newer with Compose v2 that supports `!reset`. Keep ports 3004 and 54364 free and use a local Docker context.

```sh
git clone https://github.com/RakhimovY/postmine.git
cd postmine
pnpm install --frozen-lockfile && pnpm selfhost:setup && pnpm selfhost:compose build web && pnpm selfhost:up
```

When `web` is healthy, open [localhost:3004](http://localhost:3004). The containers start without provider keys, and two things work right away:

- The [X Circle example](http://localhost:3004/en/x-circle) shows invented accounts. Scroll to **Example circle**. It is read-only and saves no draft.
- **Try without API keys** on the homepage opens [hosted PostMine](https://postmine.tech) in the same tab, in a separate workspace.

If you give this to an AI agent, limit it to the install command. The agent should not open configuration files, ask for credentials, sign in or approve spending.

Next steps:

- **Connect X.** Signing in with X needs your own X app. Create it in the X Developer Console, then run `pnpm selfhost:configure x`. The [local X app setup](docs/self-hosting.md#optional-local-x-app) lists the callback URLs.
- **Choose a read source.** After you sign in, choose a read source for your connected account. The dashboard and onboarding open only after that choice. Both options can charge you. Choose **Sign out** if you do not want paid reads.
  - **TwitterAPI.io (separate X data provider).** Required for X Analytics, Mentions, Feeds and imports. Run `pnpm selfhost:configure twitterapi` to enter your key and a daily credit cap.
  - **Official X API.** Uses your X app and covers only author analysis, one public handle per request in MCP or Chat. It cannot run Analytics, Mentions or Feeds, and it runs no automatic imports. Run `pnpm selfhost:configure official` to set a daily USD cap. X can charge your app for each profile and post returned.
- **Drafts.** Choose **Create a post**, write in **Compose**, and choose **Draft** when you are ready. Your edits save to **Drafts** as you type.
- **Publishing (opt-in).** Local publishing is off by default. Before you turn it on, stop jobs, check **Scheduled**, and review overdue posts first, because the next publish tick can send them at once. Then run `pnpm selfhost:configure publish`, enter `1` at the hidden prompt, and run `pnpm selfhost:up`. To turn it off, run `pnpm selfhost:configure publish --remove` and then `pnpm selfhost:up`.
- **Scheduler.** Scheduled posts go out only while `pnpm selfhost:jobs` runs. Start it in its own terminal after you have checked Queue and overdue posts. See [local jobs](docs/local-jobs.md).
- **AI.** Run `pnpm selfhost:configure ai-openai` for general AI and embeddings. `pnpm selfhost:configure ai-google` is an optional generation fallback only. Automatic AI calls can spend credits even with jobs stopped, so set provider budgets first. See [general AI and GIF search](docs/self-hosting.md#general-ai-and-gif-search) and [local AI access](docs/local-access.md).
- **Chrome.** Build and load the [extension](extension/README.md#build-and-load).
- **MCP.** Open **Account > MCP** and choose **Create key**. Enter a **Key name**. Leave **Allow write access** off for a read-only key. Turn it on only if the agent should save drafts, edit Context and preview Queue times. Scheduling and moving posts also need local publishing on. In your MCP client, set the HTTP endpoint to `http://localhost:3004/api/mcp` and the header to `Authorization: Bearer <key>`. Keep the key out of chat and Git.
- **Pause.** Stop `pnpm selfhost:jobs` first, then run `pnpm selfhost:compose stop -t 60`. Resume with `pnpm selfhost:up`. The [self-hosting guide](docs/self-hosting.md) covers backups, updates and recovery.

After any `pnpm selfhost:configure` change, make and verify a cold backup as the [self-hosting guide](docs/self-hosting.md) describes, then run `pnpm selfhost:up` to apply it.

Optional [chat](docs/self-hosting.md#chat-with-your-own-provider) and [Soniox dictation](docs/self-hosting.md#dictation-with-soniox) need their own keys. Each provider may charge you.

## Cloud or self-host

| | Hosted at [postmine.tech](https://postmine.tech) | Self-hosted from this repository |
| --- | --- | --- |
| Cost | [Plans and allowances](https://postmine.tech/en/pricing) | Free software. You pay the providers you connect. |
| X access | Sign in with X | Your own X app, plus a read source you choose |
| Composer, Drafts and Queue | Yes | Yes |
| Publishing to X | Yes | Off until you turn it on |
| X Analytics | Yes | Needs TwitterAPI.io |
| Mentions and Feeds | Yes | Needs TwitterAPI.io |
| Chrome extension | Yes | Build and load it locally |
| MCP | Yes | Local key on `localhost`, read-only unless you allow writes |
| AI writing | Included in plan credits | Your own provider keys |
| Post Audit | Yes, free with no sign-up | Not available |

X is the only connected publishing platform. PostMine does not publish to Threads.

Two features run only on the hosted service because they are operator jobs, not user features: the weekly shared post examples refresh and the support inbox.

## Developer docs

- [Self-hosting guide](docs/self-hosting.md): setup, provider keys, backups, updates and recovery.
- [Local jobs](docs/local-jobs.md): the scheduler and its daily jobs.
- [Local AI access](docs/local-access.md): which actions use your provider keys.
- [Chrome extension](extension/README.md): build, load and store package.

### Local development

To run only the database, use these commands from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm selfhost:setup
pnpm selfhost:db
```

To run the development server against an existing Supabase project, use Node.js 20.9+ and pnpm. Copy `.env.example` to `.env.local`, fill in the values documented inline, then run `pnpm dev` at http://localhost:3000. Run `pnpm build` and `pnpm start` for a production build.

The stack is Next.js 16 with the App Router and React 19, TypeScript, Supabase and Tailwind CSS v4.

## License

Copyright © 2026 Yerkebulan Rakhimov.

The original PostMine code in this distribution is licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (AGPL-3.0-only). Third-party materials retain their own terms. See [Third-party notices](THIRD_PARTY_NOTICES).
