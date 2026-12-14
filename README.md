<p align="center">
  <img src="public/brand/tunnel-light/lockup-render.jpg" alt="PostMine" width="360">
</p>

<h3 align="center">Write, schedule and review your X posts.</h3>

<p align="center">
  Draft posts and threads in one composer, reply in Mentions and Feeds,<br>
  and see how your posts perform. Use the hosted app or run it on your own computer.
</p>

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

**PostMine** is a free, open-source X (Twitter) copilot for solo founders. You write posts and threads in one composer, draft replies to people in Mentions and Feeds, schedule them, and read how they did. You stay the editor: nothing publishes without your approval or your schedule.

You can use the hosted app at **[postmine.tech](https://postmine.tech)** or run this repository yourself. The software is free. A self-hosted install has no PostMine subscription. You pay only the providers you connect.

> **Platform status.** X is the only connected publishing platform. PostMine does not connect a Threads account or publish through Meta's API. Bluesky is planned next.

## How people use it

- **Chrome.** Load the PostMine extension to keep editing your drafts in Chrome.
- **Write.** Create a post opens Compose, and edits autosave to Drafts. Improve writing with AI rewrites a part or a selection for you to accept or reject.
- **Schedule.** Pick the next free slot or a time. Scheduled posts wait in Queue until they are due.
- **Analyze.** X Analytics shows your stored posts, public counters and follower observations by day, with search. Self-hosted, it needs a paid read source.
- **MCP.** An MCP client on the same computer can read and draft through a local key from Account > MCP.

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
- **Paid reads.** Local X reads need a separately configured paid provider, set with `pnpm selfhost:configure twitterapi`. The provider can charge for reads. After you sign in, choose a read source for your account, or choose **Sign out**. See the [operator guide](docs/self-hosting.md#optional-x-data-key).
- **Drafts.** Choose **Create a post**, write in **Compose**, then choose **Draft**. Edits autosave to **Drafts**.
- **Publishing.** Local publishing is off by default. To turn it on, follow [publishing to X](docs/self-hosting.md#publishing-to-x). Review older due posts first, because the next publish tick can send them at once.
- **Scheduler.** Scheduled posts go out only while `pnpm selfhost:jobs` runs. Start it in its own terminal after you check Queue. See [local jobs](docs/local-jobs.md).
- **AI.** AI is configured separately from X reads. Add your provider keys with `pnpm selfhost:configure ai-openai` or `ai-google`. Opening Home or preparing drafts can spend provider credits even without local jobs. See [local AI access](docs/local-access.md) and [general AI and GIF search](docs/self-hosting.md#general-ai-and-gif-search).
- **Chrome.** Build and load the [extension](extension/README.md#build-and-load).
- **MCP.** Open **Account > MCP**, choose **Create key**, enter a **Key name**, and leave **Allow write access** off. In an MCP client on the same computer, set the HTTP endpoint to `http://localhost:3004/api/mcp` and the header to `Authorization: Bearer <key>`. Keep the key out of chat and Git.
- **Pause.** Stop `pnpm selfhost:jobs` first, then run `pnpm selfhost:compose stop -t 60`. Resume with `pnpm selfhost:up`. The [self-hosting guide](docs/self-hosting.md) covers backups, updates and recovery.

Optional [chat](docs/self-hosting.md#chat-with-your-own-provider) and [Soniox dictation](docs/self-hosting.md#dictation-with-soniox) need their own keys. Each provider may charge you.

## Cloud or self-host

| | Hosted at [postmine.tech](https://postmine.tech) | Self-hosted from this repository |
| --- | --- | --- |
| Cost | [Plans and allowances](https://postmine.tech/en/pricing) | Free software. You pay the providers you connect. |
| X access | Sign in with X | Your own X app |
| Composer, Drafts and Queue | Yes | Yes |
| Publishing to X | Yes | Off until you turn it on |
| X Analytics, Mentions and Feeds | Yes | Needs a paid read source |
| Chrome extension | Yes | Build and load it locally |
| MCP | Yes | Local key on `localhost` |
| AI writing | Included in plan credits | Your own provider keys |
| Post Audit | Yes, free with no sign-up | Not available |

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
