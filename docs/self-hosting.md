# Local self-host configuration

Use a clean checkout, Node.js 22, pnpm 10.28.0 and a local Docker engine with Compose v2.
Startup and upgrade use `/usr/bin/lockf` on macOS or `/usr/bin/flock` on Linux.
Run from the repository root. The website needs Compose support for [clearing an inherited port](https://docs.docker.com/reference/compose-file/merge/#reset-value)
with `!reset`. Use [Docker Engine 28 or newer](https://docs.docker.com/engine/network/port-publishing/) for loopback isolation.

Check the [saved Docker context](https://docs.docker.com/engine/manage-resources/contexts/) first.
The wrapper clears inherited environment variables, including `DOCKER_HOST`, `DOCKER_CONTEXT`
and `DOCKER_CONFIG`. Its saved context must point to the local engine, such as `desktop-linux`
on a Mac. Use the same local context for direct Docker commands. Pick an unused project
(`postmine-local` by default) and keep its name and checkout across restarts. To choose another
name, export `COMPOSE_PROJECT_NAME` before running any commands below. For an existing
installation, [make and verify a cold backup](#cold-backup) before changing anything.

```sh
env -i PATH="$PATH" HOME="$HOME" docker context show
pnpm install --frozen-lockfile
pnpm selfhost:setup
```

The setup command runs offline. It creates two Git-ignored files with owner-only permissions (`0600`).
It does not start containers or touch a database.
No Vercel account, provider key or environment export is needed.

* Keep **`.env.selfhost.local`** in a separate encrypted store from the data backup.
  It contains the only copy of the generated secrets. Keep it out of images, build contexts, logs and support requests.
* **`extension/config.local.json`** supplies the unpacked extension with `websiteOrigin`, `supabaseOrigin`,
  `anonKey` and optional public `klipyApiKey`. The extension build reads it directly. It needs no server environment.
* Both startup commands check these files on every start. Setup refreshes the extension file only when the public GIF key changes.

## Optional local X app

The website starts without an X app. By default Supabase Auth stays on the internal network
with its X provider off. A signed-in user's direct X connection request returns
`503 x_oauth_unavailable`.

Choose **Connect X** on the local homepage. If the running site lacks either credential,
the setup dialog shows both callback URLs and the terminal command. The local sign-in page
offers the same help when you choose **Continue with X**. Open **X setup guide** for the steps
or choose **Try without API keys** on the homepage to open [hosted PostMine](https://postmine.tech/)
in the same tab.

In website mode, the web server uses your X app's client ID and secret for direct account
connections and token operations. The same pair enables the [X provider in Supabase Auth](../selfhost/compose.x.yaml).
To exchange the authorization code, Auth also joins web's `loopback` bridge. Despite its name,
this grants **general outbound network access** to Auth. Destinations are not limited to X.
PostgreSQL, REST and Storage stay internal. No additional ports open. Database-only mode
keeps the provider off even with a configured pair.

After setup, run `pnpm selfhost:configure x` to add or replace the pair. Both prompts hide your
input. For automation, pass only a path to a regular `0600` file outside the checkout. Symlinks
are refused. Use one unquoted assignment per line for `X_CLIENT_ID` and `X_CLIENT_SECRET` only.
Values may contain letters, digits and `._~+/=-`. Never put values in command arguments or logs.

```sh
pnpm selfhost:configure x --file /private/path/to/x.env
```

To remove both entries, run `pnpm selfhost:configure x --remove`. This edits only
`.env.selfhost.local` and leaves existing account connections and the original input file alone.
Removing the pair pauses publishing but keeps the opt-in. Before restoring the pair,
[review due posts](#publishing-to-x) or remove the opt-in first.
Setup, configuration and startup reject partial, empty or duplicate entries and
[Compose interpolation](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/)
in assignments. Restore a valid private file before retrying.

After every change, make and verify a **new [cold backup](#cold-backup)** with the updated private
file. Run `pnpm selfhost:up` to apply the change. Compose [recreates Auth](https://docs.docker.com/reference/cli/docker/compose/up/)
when the pair changes, and startup replaces web and the gateway together. Removing the pair
and running `pnpm selfhost:up` disables the provider, removes the credentials from both services
and returns Auth to the internal network alone. A stop followed by
[`start`](https://docs.docker.com/reference/cli/docker/compose/start/) reuses the previous
container environment, including any credentials you removed. No image rebuild is needed.

In the [X Developer Console](https://console.x.com), configure OAuth 2.0 for a Web App
and register both callbacks. They are separate from the [Auth returns](#website-integration).

| X callback destination | Pinned URL |
| --- | --- |
| Supabase Auth for sign-in | `http://localhost:54364/auth/v1/callback` |
| Direct account connection in the website | `http://localhost:3004/api/oauth/x/callback` |

After startup, choose **Check connection**. This reads only whether the running site has both
credentials. If the site is restarting, wait for it to come back and choose **Try again**.
Continue to normal sign-in once configured. The check does not contact X, verify credentials,
connect an account, provision paid reads or test either callback. Live local X sign-in remains
unverified. [X's app guide](https://docs.x.com/fundamentals/developer-apps) recommends
`127.0.0.1` for local testing. PostMine uses the exact `localhost` URLs above.

## Check local integrations

On the local website, sign in and open **Account**, then **General**. Under **Settings**,
choose **Manage** beside **Integrations**. The Chrome panel does not include this row.

* **X** shows the connected account separately from the X app credentials. You can copy the
  callback URLs and setup command here. Enter credentials only in the terminal.
* **Read source** shows the choice for the current X account. Choose **Review** for a saved
  source or **Choose** if none is saved. Check the handle in the dialog before confirming.
  Choose X API for author analysis only or the separate provider for imports. Local settings have
  not been tested with the provider. Missing or invalid settings pause reads. **Restoring
  both can resume paid reads without another confirmation.**
* **AI** shows whether the [OpenAI and Google text Chat keys](#chat-with-your-own-provider)
  are present. It does not test access, permissions or balance.
* **Dictation (Soniox)** shows only whether the [local Soniox key](#dictation-with-soniox)
  is present. Copy the setup command and enter your key at the hidden terminal prompt.
  After applying changes, reopen Integrations. Checking settings never starts a recording
  or contacts Soniox.

Manage checks local settings and the read source separately. If either shows **Unknown**,
retry that check. An unavailable X connection or a missing handle prevents a change.
Cancel, the close button, Escape, a click outside or a swipe down returns to Integrations.
Closing before **Confirm** saves nothing. Closing during a save lets it finish and then checks
the saved choice. If the X account changes, check the new handle and select again. Your draft
stays open. The [first decision at website entry](#server-prerequisite-for-paid-reads) still
requires confirmation or sign out.

## Publishing to X

Local X publishing is **off by default** on new installs and upgrades.
Connecting X or selecting a paid read source does not enable sending. While off,
you can save drafts, preview times and unschedule posts. PostMine skips queued
work and refuses sends, retries and direct scheduling without simulating success.
Replies you write in an X window are separate.

**Stop jobs and check Scheduled before enabling or restoring publishing.**
The next publish tick can send older due posts immediately, including restored
posts. Compare them with X and unschedule anything already sent or uncertain.
Never retry an uncertain send. X may charge your app for real requests.

Configure [your X app](#optional-local-x-app), connect the intended account
and check its publish permission. In the project root run
`pnpm selfhost:configure publish` and enter `1` at the hidden prompt.
This saves `SELFHOST_X_PUBLISH_ENABLED=1` in the private `.env.selfhost.local`.
For unattended setup, use `--file PATH` with just that assignment in a regular
`0600` file. Run `pnpm selfhost:up` to apply the change.

The web server can now send real posts, threads, media and native replies,
retry failed sends, and schedule or reschedule posts. The local extension uses
the same server. MCP with write access can use `schedule_one` directly.
MCP and Chat can confirm a batch after preview. For scheduled delivery, run
[local jobs](local-jobs.md) with `pnpm selfhost:jobs`. The runner uses the
same web setting automatically. Compose alone starts no timer.

To disable sending, stop jobs, run `pnpm selfhost:configure publish --remove`
and then `pnpm selfhost:up`. This leaves scheduled posts in place.

**Changing weekly Queue slots can move scheduled posts to new times**, including
posts restored from a backup. Only unclaimed posts in the current project that
are still scheduled and linked to a slot more than two minutes in the future
on the old schedule can move. After a restore, keep
jobs off and complete the [restore checks](#restore-or-roll-back) **before
editing any slots**.

* The **Queue page** autosaves manual slot edits through `PUT /api/queue/schedule`.
  There is no advance preview of moves. You see the new times only after the save,
  when the **Scheduled** list refreshes.
* **MCP and Chat** require write access and a connected X account with publish
  permission to change weekly slots. `queue_slots_preview` lists the proposed moves.
  Only after approval does `queue_slots_confirm` save the slots and move the listed
  posts. If the Queue revision or the moves changed, nothing is saved. Review a new preview.

For suggested times from `queue_get`, display `localAt` and its label as given,
including seconds. Never pass `localAt` to `times`. For `schedule_preview`, use
`next_slots` or specify a time on a whole minute. The preview alone does not reserve a slot.

## Optional X data key

**Your provider can charge for reads.** The operator supplies a dedicated key and
chooses a daily limit in estimated provider credits for the whole installation.
There is no default amount. The [actual bill can be higher](#how-the-daily-limit-works).
Each workspace owner must also [confirm the source](#server-prerequisite-for-paid-reads)
for their connected X account. **A saved choice survives key removal.** After a
replacement or re-addition and restart, eligible requests can spend again without
another confirmation.

For an existing installation, make and verify a [cold backup](#cold-backup) before
each change. After `pnpm selfhost:setup`, run `pnpm selfhost:configure twitterapi`.
Both prompts hide your input. Run the same command to replace the key or change
the limit. For automation, use
`pnpm selfhost:configure twitterapi --file /private/path/to/x-data.env` with a
regular `0600` file outside the checkout. Supply just these two unquoted assignments,
one per line, in either order.

| Name | Value |
| --- | --- |
| `SELFHOST_TWITTERAPI_KEY` | Your [TweetAPI](https://tweetapi.com) key. TweetAPI bills per call, $0.0005 on pay as you go. PostMine counts that as 50 credits. Use letters, digits and `._~+/=-` only. |
| `X_API_DAILY_CREDIT_CAP` | A whole number from 1 to 9007199254740991. Surrounding spaces and leading zeros are accepted. Signs, fractions and exponents are refused. |

Keep the key out of command arguments, logs and the browser. Configuration rejects
symlinks, empty or duplicate values and interpolation. It writes both settings and
a fixed comment to `.env.selfhost.local`. An older key alone or a manually entered
pair without that comment stays inactive. Use the command to enable it. A cap alone
or an invalid cap blocks setup and startup before Docker runs.

Run `pnpm selfhost:configure twitterapi --remove` to delete both settings and the
comment, including a stray or invalid cap. Repair empty or duplicate key entries
first. The command leaves account choices, usage history and the input file intact.
Revoke replaced or removed keys with the provider. Old backups can still contain them.

After each change, make and verify a new cold backup with the updated private file.
Run `pnpm selfhost:up` to recreate web and apply the change. A running container
or a stop followed by `start` keeps its previous settings. Only the
[web server](../selfhost/compose.twitterapi.yaml) receives the configured pair at
runtime. The wrapper ignores inherited keys and limits. Auth, the database, the
gateway, the image build and the extension receive neither value. Anyone with Docker
access can inspect the server environment. Keep expanded Compose output private.

### Server prerequisite for paid reads

Sign in as the permanent workspace owner and connect X. On the standard local
website, **Choose a read source** appears before the dashboard or onboarding
when the connected account has no saved choice. Check the displayed handle.
Completing onboarding, reloading or opening a deep link cannot skip this decision.
**Both sources can incur charges.** There is no free
option or way to open the workspace, including drafts, before this first choice.
Choose **Sign out** if you do not want to authorize paid reads.

For **X API**, configure the [local X app](#optional-local-x-app). Make and verify a
[cold backup](#cold-backup). Run `pnpm selfhost:configure official` and enter a positive
finite decimal USD amount for this installation per UTC day. There is no default.
For file input, use `--file PATH` with a private mode 600 file containing only
`SELFHOST_X_DAILY_USD_CAP`. Back up the updated configuration and run `pnpm selfhost:up`.
Reopen the dialog, select **X API** and confirm. Request `author_analysis` with one
public X handle in MCP or Chat. PostMine reads up to two timeline pages.
X can charge your app for each profile and post returned.
No automatic imports, other X data tools or fallback run on this source.
To pause it, run `pnpm selfhost:configure official --remove` and `pnpm selfhost:up`.
Restoring the cap can resume the saved choice on the next analysis request.

For imports, select **Separate X data provider**. If settings are missing, follow the
[backup and terminal instructions](#optional-x-data-key) above. Copy
`pnpm selfhost:configure twitterapi`, enter the key and daily credit limit in
the terminal, then apply them with `pnpm selfhost:up` after the new cold backup.
Once the site is running, choose **Check configuration**. This checks the local
settings only. It cannot test the provider key, permissions or balance.

**Confirm and continue** saves the choice for this owner, workspace and X ID.
With the separate provider, search queries, handles and public post or account IDs can then go to it.
Results return to this instance. Opening PostMine can start imports and incur
charges against the provider account. A saved choice keeps the workspace and
drafts accessible even if the operator later removes the key or limit. A failed
choice read offers a retry and sign out. A changed account or revision causes
a fresh server check of the current page before another decision.

The local gate adds up to four database reads after normal account resolution.
Two project the owner and connection and can reuse the same request's reads.
Two fresh reads check the owner with the live X account and its saved choice.
Opening Integrations starts two no-store GETs. `/api/account/integrations` returns only the four
presence flags for X app credentials, OpenAI, Google and dictation. The read choice GET and
confirmation POST each resolve the default workspace and run up to two fresh reads.
A successful POST adds one choice write. Account checks only the choice again after a save.
The dialog and these requests never claim work, reserve credits or call a provider.
[The next eligible request](#when-initial-work-can-start) can start imports.

Only the server origin pair `http://localhost:3004` and `http://localhost:54364`
enables `/api/selfhost/x/read-choice`. The signed-in, permanent workspace owner can
read the current X handle, selection, opaque revision and source configuration with GET.
The handle and revision come from the same account lookup. The handle stays out of the revision and
the stored choice. If the handle disappears before confirmation, the server refuses the change.
POST requires the site's own Origin and accepts only `source` and that `revision`.
Both routes use private, no-store responses. The server resolves the owned workspace
and current connected X account with identity and read grants. Neither route contacts
a data provider. Configuration says nothing about live access or remaining balance.

- `official` requires the local X app and the installation USD limit. Missing or
  invalid settings block confirmation and analysis. Only an explicit author analysis
  uses the connected owner's OAuth credentials and refresh. It skips shared caches.
  X sign-in, connection, grant identity, revocation and publishing remain separate.
- `twitterapi` requires `SELFHOST_TWITTERAPI_KEY` and a positive safe integer
  `X_API_DAILY_CREDIT_CAP`. The hosted key cannot substitute. A missing or invalid
  value blocks new reads and confirmation without changing the prior selection.
  There is no automatic fallback. Requests without a workspace cannot use the key.

The server manages connections using the service role. Anonymous and authenticated
clients retain only the reads allowed by row security on `social_accounts`.

The server reads and writes the choice with the service role in `x_collection_coverage`,
using the reserved subject `0`, job `range` and key `x-read-choice:<X user ID>` within
the workspace. Existing row security lets the owner inspect the nonsecret checkpoint
but denies client writes. It contains only version, owner ID, X user ID, source and
revision. A competing or stale confirmation returns 409. No lease is taken.
The row has no expiry and survives a restart or disconnection. Reconnecting the same
X ID under the same owner reuses it. Another X ID needs its own choice. A corrupt or
owner-mismatched checkpoint blocks reads. Deleting the workspace cascades to the row.

### How the daily limit works

For X API author analysis, the standard [X rates](https://docs.x.com/x-api/getting-started/pricing)
checked on 2026-12-13 are USD 0.005 per post and USD 0.010 per user. The database
reserves USD 0.010 for the profile and up to USD 0.300 per page for 20 posts and
20 users. Each successful page counts the returned resources, including expansions.
Unknown usage keeps the full reservation. A budget refusal stops that request.
These conservative estimates exclude discounts and can differ from your invoice.
Each new analysis uses at most one of the existing 20 daily author reads.

For the separate provider, all accounts and workspaces on the same database share one UTC day of estimated
X data credits. Before each paid attempt, including retries, the database reserves
the full estimate only if it fits. Concurrent requests compete for the same room.
Home search uses the same reservation once per page. The limit resets at midnight
UTC by the database clock. Restarting web or replacing the key does not reset usage.

Successful reads count the estimated usage up to the amount reserved. A larger
estimate is clamped to that reservation. Failed requests that went out and
unsettled reservations can count in full. **The provider may bill more.** Check
its usage report and set a provider spending limit if available. These estimates
are separate from PostMine AI credits.

Deleting a workspace or user and purging disconnected account data erase the raw
receipts. The database keeps only the UTC date and a combined credit total for
deleted reads, with no expiry. Only the matching date counts toward admission.
Account and run limits still use their own live receipts.

Other installations with separate databases and direct use of the key are outside
this limit. The database cannot recover receipts deleted before the upgrade or
usage after a restored backup's cutoff. Reconcile missing usage before resuming
paid reads or wait for the next UTC day. Old backups can contain erased data and
saved choices.

### When initial work can start

In standard Compose, setup, startup, confirmation and reading the choice status
make no paid X data requests. Neither sign-in nor the X connection callback spends
read credits. A page opened after the redirect can issue a separate request that does.

- X collection, Mentions sync, People feeds, Feeds post lookups and fresh banger
  searches need the live owner's confirmed separate provider, matching account,
  valid key and cap. This also applies to eligible MCP refreshes. Dashboard activity
  after inactivity can trigger a return refresh. Opening an Analytics period reaching
  back more than 28 days can request an older range in the background.
- General AI requires a nonblank server `OPENAI_API_KEY`. Dedicated Chat credentials
  and a fallback model alone cannot start those jobs. Daily can run without X reads.
- Automatic voice detection, onboarding evidence and creator analysis, Home card preparation
  and retry, topic feed discovery and Authors writers need both. The primary topic
  embedding model uses the same general key.

Configure [general AI](#general-ai-and-gif-search) separately. The checks establish
configuration only. They neither validate a key with the provider nor confirm funds.
A blocked start uses no attempt, first free run or refresh unit. After the first choice, saved profiles, cards
and cached reads remain available. Blocked voice and onboarding work can appear
failed or unavailable and Daily can show waiting. These responses do not spend or
reset attempts. Signing in, binding the voice source and publishing are unchanged.

On a configured server the next authenticated `POST /api/onboarding/start` or
`POST /api/home/enter` (website or extension) can resume the initial X imports in
the background, even with an existing deck or without general AI. The server checks
the live owner, workspace, X identity, read grants, source, key and cap again before
collection. A Home response can still say `unavailable` because cards require AI.
The early Home request during onboarding keeps its own prerequisites.

The server uses the same reserved subject and job as the choice, with a separate
`x-read-first-run:<X user ID>` key. One lease lasts at most 800 seconds. A later
eligible POST can take over after expiry or resume partial work. It skips each
portion already proven in storage, including work from an older installation.

- Analytics needs a successful 28 day window. A 7 day return refresh alone leaves it pending.
- The own post load needs a complete initial scan. With `provider_no_cursor`, another
  attempt may read the first page again and spend credits under the same daily cap.
- Mentions needs a finished account wide incoming scan covering the initial week
  up to the provider's two minute margin. A paused page or 24 hour read is insufficient.

Reconnecting the same X ID or changing the source or revision does not restart a
completed import. The 90 day purge after explicit disconnect removes analytics for
the real X ID. The choice and completion marker survive under subject `0`, so this
path will not refill purged data. Workspace deletion removes both markers.
Ongoing daily and weekly refreshes still need the hourly `/api/cron/x-analytics`
job. Compose starts no scheduler.

## Start the website and Supabase

Keep TCP ports 3004 and 54364 free. The source build uses the pinned Node image, the frozen
pnpm lockfile and public npm and Google Fonts downloads. The Supabase images come from public ECR.
No PostMine account, paid Supabase project, Vercel account or private registry is needed.

```sh
pnpm selfhost:compose build web
pnpm selfhost:up
pnpm selfhost:compose ps
pnpm selfhost:compose logs --tail 40 web
```

Open [the website](http://localhost:3004). The root redirects to `/en`. The [web overlay](../selfhost/compose.web.yaml)
reuses the database installation below. Always start through `pnpm selfhost:up` so setup and the
schema check finish before the gateway opens. Startup replaces web and Kong together because
Kong joins the specific web container's network namespace. Web health requires a successful
`HEAD /api/health` and an anon request through Kong to the installed `workspaces` table with a
zero-row limit. Check `web` for REST readiness. Kong's own health check covers Storage.

If Docker reports `address already in use` or `port is already allocated`, check the named port
with `lsof -nP -iTCP:3004 -iTCP:54364 -sTCP:LISTEN` and check `docker ps` for another installation.
Free the port with its owner's help, then rerun `pnpm selfhost:up`. The database may already be
running. Keep the pinned ports and existing volumes.

### Reuse a versioned image

The build produces a local `<project>-web:0.1.0` image. There is no registry release.
For another installation of the same revision and CPU architecture, save the image privately
on the source machine and load it on the destination after setup. The example uses the default
project name on both machines. Use the matching project tag if you chose another name.

```sh
# Source
docker image save -o "$HOME/postmine-web-0.1.0.tar" postmine-local-web:0.1.0

# Destination, in place of the source build
docker image load -i "$HOME/postmine-web-0.1.0.tar"
pnpm selfhost:up
```

Transfer only a trusted image. It contains the application code. Keep the archive outside Git.
The destination supplies its own keys. Rebuild after source changes. When replacing an installation
on the same localhost origin with fresh keys, clear the browser's site data and cached scripts.

### Stop and remove

For a temporary pause, stop any external jobs first, then use `pnpm selfhost:compose stop -t 60`.
Resume the same installation with `pnpm selfhost:up`. For a move, leave the source stopped.
[`pnpm selfhost:compose down -t 60`](https://docs.docker.com/reference/cli/docker/compose/down/)
removes containers and networks and keeps all three named volumes. Do this before switching to database-only mode.

**Permanent deletion** removes this project's database, database configuration and stored files.
Confirm the context and project and make a backup first. The private setup files and image remain.

```sh
pnpm selfhost:compose down --volumes
```

### Resource measurements

Allow space for the images, volumes and Docker build cache. Resource use for this build is unverified.

## Start the local database alone

After setup, keep port 54364 free. When switching back to the website, run
`sh selfhost/compose.sh down` first to release the database-only network and port.

```sh
pnpm selfhost:db
```

Both startup commands validate the local addresses and the migration files before Compose.
They start PostgreSQL alone to check the installation marker. Auth and Storage can change
their own schemas at startup. They start only after a matching marker and `public.workspaces`
are found, or on an empty database. Only a fresh install runs the application SQL after
Auth and Storage initialize. PostgREST and Kong start last. On any previous marker, both
commands stop before starting Auth, Storage, REST, Kong or web. Take the database down and
follow the [explicit upgrade](#upgrade-the-local-read-budget-schema). Startup never upgrades it.

In database-only mode only `127.0.0.1:54364` is published. Use `http://localhost:54364` for clients.
The database stays on `db:5432` inside the project network. Local email signup confirms immediately.
Anonymous signup also works. No mail server, external login, website or jobs start here.

Stop with `sh selfhost/compose.sh stop`. Restart with `pnpm selfhost:db`. The Compose wrapper
uses only the generated file, a clean environment and the selected `COMPOSE_PROJECT_NAME`.
Run the database command for startup so that the gateway opens only after the application schema is ready.
The install runs as `postgres` in one transaction. A comment on the new private schema identifies the
completed replay. An unknown migration set or an unrecognized database stops startup. Restore the
matching checkout, configuration and volumes before continuing.

### What is in an empty database

This distribution includes 289 SQL files in `supabase/migrations`. Two data-only migrations are excluded.
The [local replay](../selfhost/replay.mjs) pins the names, order and contents of 284 files.
It skips four repairs and conversions for existing installations and one reduced library migration.
That file keeps only the `author_x_id` column definition. The deck migration adds it independently.
The retired pool worker has no job to claim, so its six unused permit rows are omitted too.
An empty library returns `insufficient_pool` until suitable cards are available. This is a bootstrap
state and does not complete onboarding.

| Retained data | Why the application needs it |
| --- | --- |
| `public.ai_budget_policies` | Policy versions bind the ledger to its grants. Registered signup needs `billing-v2-free` for the starter grants. |
| `public.ai_budget_rates` | Each policy needs the provider, model and usage rates used for accounting. |
| `public.ai_budget_action_envelopes` | Action stages use these limits to reserve and settle work. |
| `storage.buckets` | `media` allows public reads and member uploads within a workspace. `post-images` accepts allocated owner uploads. `chat-attachments` is server-only. Both private buckets use server-authorized reads. |
| `private.time_zone_names` | Queue scheduling and analytics validate names from PostgreSQL's time-zone catalog. |
| `auth.schema_migrations` and `storage.migrations` | Auth and Storage manage their own schema versions across restarts. |

The database image provides Supabase roles, extensions and the Realtime publication. The replay
preserves the application policies, grants and triggers, including those on `auth.users` and
`storage.objects`. The [read-only comparison](../selfhost/verify.sql) includes grants, owner and
RLS flags on `storage.buckets` and `storage.objects` alongside the policies. It computes counts and digests
of schema definitions and required data without user rows, random IDs or creation times.

## Cold backup

Keep the working checkout, its exact revision, architecture and **all** its images. A build
can replace the same `0.1.0` tag. Before **any** update or move, verify a cold backup of the
current installation. A [physical PostgreSQL backup](https://www.postgresql.org/docs/17/backup-file.html)
needs the whole stopped cluster. The `db` volume includes users, sessions, encrypted account
credentials, drafts, schedules and Storage metadata. Also take `db-config` and the matching
`storage` volume with the actual bytes and extended attributes.

Disable every external timer, worker and retry source first. This Compose stack has no scheduler.
Drain in-flight requests and record outstanding sends for reconciliation. Stop web, then shut
down the rest before the final snapshot. For a move **never restart the source**, even for a
quick check. Keep old job runners disabled so they cannot call the replacement at the same URL.

Use Bash or Zsh in the old clean checkout with the original project selected. Set `data_store`
and `key_store` to separate private, encrypted directories **outside** all checkouts and build
contexts. Keep their paths privately. Stop on any error. Use the same saved local Docker
context throughout. Check that running image IDs still match their tags before stopping.

```sh
set -eo pipefail
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG
docker context show
backup=$(mktemp -d "${data_store:?}/postmine.XXXXXXXX")
keys=$(mktemp -d "${key_store:?}/postmine.XXXXXXXX")
project=${COMPOSE_PROJECT_NAME:-postmine-local}
web="$project-web:0.1.0"
docker volume inspect "${project}_db" "${project}_db-config" "${project}_storage" >/dev/null
for id in $(sh selfhost/compose.sh -f selfhost/compose.web.yaml ps -aq); do
  ref=$(docker inspect -f '{{.Config.Image}}' "$id")
  test "$(docker inspect -f '{{.Image}}' "$id")" = "$(docker image inspect -f '{{.Id}}' "$ref")"
done
pnpm selfhost:compose stop -t 60 web
pnpm selfhost:compose down -t 60

cp -p .env.selfhost.local "$keys/"
cmp -s .env.selfhost.local "$keys/.env.selfhost.local"
shasum -a 256 .env.selfhost.local > "$backup/config.sha256"
git rev-parse HEAD > "$backup/revision"
printf '%s\n' "$web" > "$backup/web"
sh selfhost/compose.sh run --rm --no-deps -T archive -czf - db db-config storage > "$backup/volumes.tar.gz"
gzip -t "$backup/volumes.tar.gz"
sh selfhost/compose.sh run --rm --no-deps -T archive -dzf - < "$backup/volumes.tar.gz"
sh selfhost/compose.sh --profile maintenance config --images | LC_ALL=C sort > "$backup/services"
cat "$backup/services" "$backup/web" | xargs docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' > "$backup/images"
docker image save -o "$backup/web.tar" "$web"
xargs docker image save -o "$backup/services.tar" < "$backup/services"
(
  cd "$backup"
  tar -tf services.tar >/dev/null
  tar -tf web.tar >/dev/null
  shasum -a 256 revision services web images config.sha256 volumes.tar.gz services.tar web.tar > SHA256SUMS
  shasum -a 256 -c SHA256SUMS
)
```

Keep the checksum manifest trusted. Store the whole private file separately, including
`CREDENTIALS_ENCRYPTION_KEY`, JWT signing material, database password, cron secret and any
operator configuration. Keep external provider settings and disabled job definitions there too.
Losing the encryption key makes the saved account credentials unusable. The checksum pairs
the data with the original configuration without displaying a value. Never commit or ship
either backup. For a database-only installation use `sh selfhost/compose.sh down -t 60`,
omit web-specific commands and record just the service images.

## Restore or roll back

Use the saved checkout and image versions on the same architecture. Keep jobs off. Confirm
the old project is down and keep its volumes intact. Start from an unused project name,
empty destination and the matching clean checkout with frozen dependencies. Check
`docker ps -a`, `docker network ls`, `docker volume ls` and `docker image ls` for the chosen
name and `lsof -nP -iTCP:3004 -iTCP:54364 -sTCP:LISTEN` for listeners. Stop on a collision.
Never extract over a populated volume. Set `backup` and `keys` to the trusted pair above.

```sh
export COMPOSE_PROJECT_NAME=postmine-restored
set -eo pipefail
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG
docker context show
test -z "$(docker volume ls -q --filter "name=^${COMPOSE_PROJECT_NAME}_")"
test "$(git rev-parse HEAD)" = "$(cat "$backup/revision")"
(cd "$backup" && shasum -a 256 -c SHA256SUMS)
(cd "$keys" && shasum -a 256 -c "$backup/config.sha256")
test ! -e .env.selfhost.local
test ! -L .env.selfhost.local
cp -p "$keys/.env.selfhost.local" .
shasum -a 256 -c "$backup/config.sha256"
pnpm selfhost:setup

# On a clean engine. Skip loading images already present with matching IDs.
docker image load -i "$backup/services.tar"
docker image load -i "$backup/web.tar"
cat "$backup/services" "$backup/web" | xargs docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' | cmp -s "$backup/images" -
docker image tag "$(cat "$backup/web")" "$COMPOSE_PROJECT_NAME-web:0.1.0"

sh selfhost/compose.sh run --rm --no-deps -T archive -xzf - < "$backup/volumes.tar.gz"
sh selfhost/compose.sh run --rm --no-deps -T archive -dzf - < "$backup/volumes.tar.gz"
sh selfhost/compose.sh down -t 60
pnpm selfhost:up
pnpm selfhost:compose ps
```

[Loading images](https://docs.docker.com/reference/cli/docker/image/load/) restores the saved
tags. Avoid overwriting unrelated tags. Retag the old web image for the new project even if
the version string is unchanged. If using the retained checkout, verify its existing private
file against `config.sha256` and skip copying it. Setup can regenerate the extension JSON.
For database-only recovery, omit the web image and use `pnpm selfhost:db`. Always run
`sh selfhost/compose.sh down` before switching from that mode to `pnpm selfhost:up`.

Check health, session, profile, actual attachment bytes, credential decryption and drafts.
After **any restore or rollback**, keep jobs off and complete reconciliation **before
changing weekly Queue slots or resuming jobs**. A slot edit can move restored posts.

* Compare every scheduled or publishing post and each target with provider history,
  including sends since the snapshot. Check IDs, scheduled times, plans, targets and
  attempts. Account for partial sends and uncertain outcomes.
* In Queue, unschedule posts that were already sent, even partially, and any whose
  delivery is uncertain. Never retry an uncertain send.
* If cancellation is unavailable or any outcome remains unresolved, **keep jobs off
  and do not edit weekly slots**. Resume only confirmed pending work on **one** installation.

## Update without a schema change

* Complete the cold backup and verify recovery in fresh volumes first. Keep a separate clean
  checkout for the candidate. Leave the original checkout, images and stopped source untouched.
* Stop the restored web and run `pnpm selfhost:compose down -t 60` before changing checkouts.
  Use the same service images, bootstrap digest, keys and localhost origins. In the candidate,
  install frozen dependencies and copy the verified private file as for a restore. With the
  recovered project selected, run `pnpm selfhost:setup`. Compare
  `sh selfhost/compose.sh --profile maintenance config --images | LC_ALL=C sort` with the saved
  `services` list. Stop on a difference. Run `pnpm selfhost:compose build web`, then `pnpm selfhost:up`.
  Repeat the [restore checks](#restore-or-roll-back) before editing weekly slots or enabling jobs.
* If the build, marker check, startup or data check fails, keep jobs off, stop the candidate
  and run `pnpm selfhost:compose down -t 60` without deleting its volumes. Restore the verified
  snapshot into another empty project with the old checkout and saved images as above.

## Upgrade the local read budget schema

From 281 (`20261213090000_x_official_read_budget.sql`), the upgrade applies
`20261213100000_x_daily_accounting.sql` to reach 282 and
`20261213110000_x_official_read_usd_bounds.sql` to reach 283. From 282 it skips the first change.
All three versions then apply `20261213120000_studio_draft_binding.sql` to reach 284.
This links new Studio saves to their drafts. Existing cards keep their previous state.
The upgrade does not enable official reads. The private schema comment
is `postmine:` followed by the SHA-256 of the ordered, LF-normalized migration set, including file names.

| Installation | Digest |
| --- | --- |
| 281, previous | `4b72dda0596729840f959aaddc17abd926198ce34521c8f13695bdba5871a5ad` |
| 282, previous | `0b644896b37087ba233994c5ce26e63c337ec70bce36371389ded55f932e8c22` |
| 283, previous | `7d07aa355cf08f473bf42c4fed2c89711bbd11c8f15580fbad42e730d55ca1cd` |
| 284, current | `2adf30c4009b9c366e471ee8d2a8c21cb5506d9d826b977f4234a5ce21fcd5a1` |

Upgrade only a restored copy with the exact 281, 282 or 283 marker and matching schema from this distribution.
The 284 marker triggers verification only. For any other marker, stop and restore the matching
checkout and backup. Never mix SQL or volumes from different distributions.

Make a [cold backup](#cold-backup) with the old checkout. **Restore and test it in a
separate project with fresh volumes** using the [recovery procedure](#restore-or-roll-back),
including the saved images, private configuration and checks of the actual data. Leave jobs
disabled and the original project down. Upgrade only this tested copy. In both shells,
replace `postmine-restored` with its exact name. Export it before any command so the wrapper
cannot fall back to the original project. Stop the restored project in the old checkout.

```sh
export COMPOSE_PROJECT_NAME=postmine-restored
pnpm selfhost:compose down -t 60
```

In a clean candidate checkout keep the same local Docker context, restored project name
(`COMPOSE_PROJECT_NAME`), architecture, service images and trusted `backup` and `keys` paths.
Stop on any failure. The web build replaces the restored project's web image tag.

```sh
export COMPOSE_PROJECT_NAME=postmine-restored
set -eo pipefail
docker volume inspect "${COMPOSE_PROJECT_NAME}_db" "${COMPOSE_PROJECT_NAME}_db-config" "${COMPOSE_PROJECT_NAME}_storage" >/dev/null
pnpm install --frozen-lockfile
test ! -e .env.selfhost.local && test ! -L .env.selfhost.local || exit 1
cp -p "$keys/.env.selfhost.local" .
shasum -a 256 -c "$backup/config.sha256"
pnpm selfhost:setup
sh selfhost/compose.sh --profile maintenance config --images | LC_ALL=C sort | cmp -s "$backup/services" -
pnpm selfhost:compose build web
pnpm selfhost:compose down -t 60
pnpm selfhost:upgrade
pnpm selfhost:up
pnpm selfhost:compose ps
```

For database-only use, omit the web build and replace `pnpm selfhost:up` with
`pnpm selfhost:db`. Repeat the [restore checks](#restore-or-roll-back) before editing weekly slots
or enabling jobs.

Use the same OS account and home directory across checkouts. Startup and upgrade share a
per-project file lock in that directory. A second upgrade waits through cleanup, then verifies
the current schema. The OS releases the lock at exit, including on error. Leave the empty
lock file in place. Keep manual Docker commands and other writers stopped during the upgrade.

Before every Compose `up`, all three commands check which running, paused or restarting
containers mount the exact `${COMPOSE_PROJECT_NAME}_db` volume, including other projects.
Startup can reuse only the selected project's single regular `db` service. Upgrade requires
the volume to be free. A failed lookup stops the command. A refusal never stops a container.

The upgrade accepts no arguments. It checks all four file digests and refuses running project
containers. A unique temporary Compose project starts only PostgreSQL on the internal network
with image pulls disabled. It mounts the restored project's existing `db` and `db-config`
[volumes as external](https://docs.docker.com/reference/compose-file/volumes/#external).
One transaction takes the upgrade lock and reads the marker. On 281, 282 or 283 it refuses live
REST, Auth or Storage connections and verifies the starting fingerprint. It checks the
fingerprint after each migration and writes only the final 284 marker. A failure rolls back
the entire upgrade. On 284 it only verifies the fingerprint. An empty, partial or unknown
installation cannot upgrade.
After any start attempt, even a failed one, the command takes down only its own temporary
project and preserves the volumes.

**Interrupted upgrade or failed cleanup.** A detached PostgreSQL container can outlive
the lock. Keep jobs and services down. Select the restored project again and
[inspect its volume](https://docs.docker.com/reference/cli/docker/container/ls/#volume)
on the same saved local Docker context.

```sh
export COMPOSE_PROJECT_NAME=postmine-restored
env -i PATH="$PATH" HOME="$HOME" docker ps --all --filter "volume=${COMPOSE_PROJECT_NAME}_db" \
  --filter status=running --filter status=paused --filter status=restarting \
  --format '{{.ID}} {{.Names}} {{.Status}} {{.Label "com.docker.compose.project"}}'
```

Confirm the upgrade process has exited. Match the exact `postmine-upgrade-…` project
to your interrupted command's Docker output. If ownership is uncertain or inspection
fails, stop here. Leave other containers alone. Only for your confirmed abandoned project,
set `abandoned` to its full temporary name and run the following without removing volumes.

```sh
sh selfhost/compose.sh -f selfhost/compose.web.yaml -f selfhost/compose.upgrade.yaml \
  -p "${abandoned:?verified temporary project required}" down -t 60
```

Repeat the volume inspection. Once it succeeds with no rows, run `pnpm selfhost:upgrade`
again before starting services. If the transaction committed, the command verifies the
current fingerprint without reapplying any migration.

The upgrade from 281 to 282 changes six [fingerprint parts](../selfhost/verify.sql).
Relations including table grants go from 616 to 618, columns from 2012 to 2014,
constraints from 1168 to 1169, indexes from 425 to 426, functions including their
grants from 505 to 506 and triggers from 73 to 74. All ten other parts match,
including schema and default grants and the existing row security policies.

From 282 to 283 the new `scope_id` index raises relations from 618 to 619 and indexes
from 426 to 427. The function fingerprint changes because `x_official_read_reserve`
gains account and run USD limits. Both are required for Replies reservations. The function
count stays at 506. The other 13 parts match.

From 283 to 284 the private Studio draft binding table and two functions change five parts.
Relations rise from 619 to 622, columns from 2014 to 2017, constraints from 1169 to 1173,
indexes from 427 to 429 and functions from 506 to 508. The other 11 parts match.

The 16 fingerprint parts compare selected catalog definitions,
grants and required system rows. They cannot prove the integrity of user data, stored bytes,
secrets, the full Auth or Storage schema, or the absence of changes outside the query.
A mismatch reports the differing categories. Never edit the marker, pins or SQL to bypass
a refusal. No other schema transition or engine upgrade is supported.

**Rollback.** Keep jobs disabled, stop the candidate and run `pnpm selfhost:compose down -t 60`.
Retain its volumes. Use the old checkout, saved images and the verified backup to
[restore into another empty project](#restore-or-roll-back). Reconcile sends and changes
since the snapshot before editing weekly slots or resuming work. Never run the old checkout
against upgraded volumes.

## Website integration

The wrapper supplies `.env.selfhost.local` as Compose's explicit `--env-file` in a clean shell.
The [build allowlist](../selfhost/Dockerfile.dockerignore) excludes local settings, extension
configuration, Git history and agent files. Never pass the whole file to a container or build,
print expanded Compose configuration, or distribute a running container's filesystem.

| Consumer | Required inputs and routing |
| --- | --- |
| Browser | `NEXT_PUBLIC_ORIGIN` is `http://localhost:3004` for both pages and `/api`. `NEXT_PUBLIC_SUPABASE_URL` is `http://localhost:54364`. The [image](../selfhost/Dockerfile) builds with those fixed addresses and placeholders. [Startup](../selfhost/start.mjs) fills them with the public `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and optional `NEXT_PUBLIC_KLIPY_API_KEY` in the container. The private file names the first one `NEXT_PUBLIC_SUPABASE_ANON_KEY`; Compose passes it to web under the new name. |
| Web server | The browser inputs plus `SUPABASE_SECRET_KEY`, `CREDENTIALS_ENCRYPTION_KEY` and `CRON_SECRET` reach the server at runtime. The private file names the first one `SUPABASE_SERVICE_ROLE_KEY`; Compose passes it to web as `SUPABASE_SECRET_KEY`. Web and Auth receive the [optional X app pair](#optional-local-x-app). Only web receives the optional [general AI keys](#general-ai-and-gif-search), [Chat keys](#chat-with-your-own-provider), [Soniox key](#dictation-with-soniox) and [X data key and limit](#optional-x-data-key). `PORT=3004` inside the container matches the host. Only web publishes ports, both on `127.0.0.1`. |
| API gateway | Share the web network namespace (`network_mode: service:web` on the gateway). Listen on 54364 and publish that port on loopback through `web`. This lets the server, browser and extension all reach the exact same public Supabase address. Route `/auth/v1`, `/rest/v1` and `/storage/v1` to their private services. Accept the generated anon and service role keys. |
| Private callers | `SUPABASE_INTERNAL_URL` is `http://web:54364`. `POSTMINE_INTERNAL_URL` is `http://web:3004`. Jobs use the latter with `CRON_SECRET` as a bearer credential. Keep both internal addresses out of redirects, tokens and browser bundles. |
| Database | Use `POSTGRES_HOST` (`db`), `POSTGRES_PORT` (`5432`) and `POSTGRES_PASSWORD` for local service connections. Keep the database private. Reuse the original password with its volume. |
| Auth and token verifiers | Use the same `JWT_SECRET` text for HS256 signing and verification. Set the site URL from `NEXT_PUBLIC_ORIGIN`, external API base from `NEXT_PUBLIC_SUPABASE_URL`, and session issuer from `AUTH_JWT_ISSUER` (`http://localhost:54364/auth/v1`). Use the comma-separated `AUTH_REDIRECT_URLS` below for returns. |

The listening and published ports must match. Sign-in and sign-out redirect to the origin in
`request.url`, which Next builds from its hostname and listening port. Leave the hostname unset
for `next dev` and `next start`. Passing `-H 0.0.0.0` puts that address in redirects instead of `localhost`.

Supabase Auth returns the website to `http://localhost:3004/api/auth/callback` with the request's query parameters.
For the unpacked Chrome extension, Auth returns to `https://caiabaojkkhomegfbadljienmekinpch.chromiumapp.org/auth/callback`.
Both come from the same local configuration as [the extension build](../extension/build-config.mjs).
Keep `localhost` consistent. Other host spellings change the origin and can break cookies and extension permissions.

The current [Supabase clients](../src/lib/services/supabase.ts) use the public URL even on the server.
Publishing a port on the host alone cannot provide that URL inside an isolated container.
The [extension verifier](../src/lib/auth/extension-server-auth.ts) also checks the public issuer.
The [browser policy](../src/lib/csp.ts) allows this exact HTTP gateway for requests and images
when both localhost origins match. Hosted policies stay unchanged. Billing and
background jobs are outside this local baseline.

### Local cron jobs

Compose starts no scheduler. Run `pnpm selfhost:jobs` separately and see
[local jobs](local-jobs.md) for options and the [hosted schedule](../vercel.json)
for comparison. Review [publishing to X](#publishing-to-x) first.
The optional `--analytics` flag needs the TweetAPI key and credit cap.
The optional `--writers` flag needs `OPENAI_API_KEY` on web. Both can incur charges.

All ten GET routes require the server's `CRON_SECRET` as a bearer token.
A missing or incorrect token returns HTTP 401. An unset server secret returns HTTP 500.

| Route | Hosted time (UTC) | Local status | Effect of a failed or missed call |
| --- | --- | --- | --- |
| `/api/cron/publish` | Every minute | With local X publishing enabled | Due posts can go out on a later tick. |
| `/api/cron/token-health` | Daily 06:00 | Eligible | No scan count. Account status stays unchanged. |
| `/api/cron/x-circle-shares-purge` | Daily 04:00 | Eligible | Expired shares remain until a successful purge or save. |
| `/api/cron/x-analytics` | Hourly at minute 00 | `--analytics`, may cost money | No hourly purge or refresh. |
| `/api/cron/billing-reconcile` | Every 10 minutes | Excluded | No payment reconciliation. |
| `/api/cron/spend-rollup` | Daily 01:30 | Eligible | A later successful call covers all pending complete UTC days. |
| `/api/cron/post-library-refresh` | Monday 04:00 | Excluded | No weekly library update. |
| `/api/cron/product-updates` | Daily 05:00 | Disabled | No daily website refresh. |
| `/api/cron/post-studio-writers` | Every 5 minutes | `--writers`, may cost money | No automatic draft generation. |
| `/api/cron/post-studio-retention` | Daily 03:15 | Eligible | Any remaining expired posts await cleanup. |

### Local rate limits

The standard Compose setup runs one Node web process without Redis. With the exact
`http://localhost:3004` site and `http://localhost:54364` Supabase origins, all routes in
that process share [sliding windows](../src/lib/rate-limit.ts) in memory. **Restarting
web clears these counters**, including daily counts. Your account's AI credit balance
and the [database's X read estimates](#how-the-daily-limit-works) stay the same.
Separate processes or replicas each have their own in-memory allowance.

[Redis configuration](../src/lib/services/upstash.ts) resolves the URL and token
separately, preferring each nonempty Upstash value over its KV alias. A complete
pair takes precedence. If either value is still missing, the local web process
uses the in-memory windows. Other production builds require Redis for these checks.

* MCP allows 60 requests per minute per verified key. A full window returns HTTP 429
  with `Retry-After: 60`. `writer_run` also allows 10 attempts per key per hour.
* Feeds discovery, people pages and Mentions sync share 30 requests per user per minute.
  The website and MCP share daily allowances of 50 Feeds refreshes and 50 Mentions
  syncs per user. Only MCP uses the separate daily allowance of 20 fresh X author
  reads per user. These allowances reset at midnight UTC. `limits_get` spends one
  MCP request and reads the daily counts without reducing them.

Authentication and each action's own credit and provider limits still apply. Without Redis the X
gateway has no shared request pacing, author analysis lacks its 12-hour cache and
My Replies can only use cached parent posts. Shared Post Audit provider limits, Redis locks and job
flags also remain unavailable. The X account lease below uses Postgres independently.

### General AI and GIF search

After `pnpm selfhost:setup`, choose the features you want. Each command prompts
without echoing the value and updates only its own field in `.env.selfhost.local`.

| Command | Field | Use |
| --- | --- | --- |
| `pnpm selfhost:configure ai-openai` | `OPENAI_API_KEY` | General AI and embeddings, server only |
| `pnpm selfhost:configure ai-google` | `GOOGLE_GENERATIVE_AI_API_KEY` | Optional generation fallback, server only |
| `pnpm selfhost:configure klipy` | `NEXT_PUBLIC_KLIPY_API_KEY` | Public browser key for GIF search on web and in Chrome |

Append `--file PATH` for a private mode 0600 file containing one unquoted
`NAME=value` line, or `--remove` to clear that entry. Stop jobs before changes.
Build the current image once with `pnpm selfhost:compose build web`. Run
`pnpm selfhost:up` after each change. [Chat](#chat-with-your-own-provider)
uses separate keys. The Account AI indicators cover Chat only.

**Automatic calls can spend provider credits even with jobs stopped.** Set provider
budgets before enabling AI. Opening Home, completing onboarding, preparing daily
Studio drafts, learning tone and discovering feeds can send profile or post data
to providers. Composer rewrites and manual writers can also incur charges. Existing
[read permissions](#when-initial-work-can-start) and credit checks still apply.
Without the primary key, local writers leave due slots and expired leases untouched.
After restoring it, [`pnpm selfhost:jobs --writers`](local-jobs.md) can pick them up.
Review due posts first if X publishing is enabled.

Use only a dedicated **public** KLIPY key. Opening the picker sends requests
and search terms directly to KLIPY. Without the key, search makes no request.
After adding, changing or removing it, bypass the website cache and rebuild with
`pnpm --dir extension build`, then reload the unpacked extension. For an extension
build without starting web, run `pnpm selfhost:setup` first to refresh its public config.

### Chat with your own provider

After `pnpm selfhost:setup`, choose either or both providers for text Chat. Run the
matching command from the repository root and enter the key at the hidden prompt.
Run it again to replace that key. Setup, configuration and startup make no model
requests and cannot verify your key or model access.

| Add or replace | Private file field | Models in the [picker](../src/lib/chat/catalog.ts) |
| --- | --- | --- |
| `pnpm selfhost:configure openai` | `SELFHOST_CHAT_OPENAI_KEY` | GPT-6 Luna (default), GPT-6.1 Terra, GPT-6.2 Sol |
| `pnpm selfhost:configure google` | `SELFHOST_CHAT_GOOGLE_KEY` | Gemini 4 Hydrogen, Gemini 4 Neon |

For file input use `pnpm selfhost:configure openai --file /private/path/to/openai.env`
or `pnpm selfhost:configure google --file /private/path/to/google.env`. Each regular
`0600` file outside the checkout must contain just its own unquoted `NAME=value`
assignment from the table. Use letters, digits and `._~+/=-` only. Avoid symlinks.
Never put a key in arguments, logs or the extension.

To remove a key, run `pnpm selfhost:configure openai --remove` or
`pnpm selfhost:configure google --remove`. Each command changes only its own entry in
`.env.selfhost.local`. The other provider, X and the source file stay intact. Revoke
old keys at the provider separately. Older backups can still contain them.

For an existing installation, verify a [cold backup](#cold-backup) before changes
and save a new one with the updated private file afterwards. Build the current web
image once with `pnpm selfhost:compose build web` if needed. Run `pnpm selfhost:up`
after each change to recreate web and the gateway. A container restart alone keeps
the old environment. Key changes alone need no rebuild.

Sign in and finish onboarding at `http://localhost:3004` with the gateway at
`http://localhost:54364`. In Chat on the website or Chrome panel, choose a model
and send a text message. With Google alone, select a Gemini model first. The picker
always lists all five models. If the selected key is missing, the server returns
`503 chat_unavailable` without contacting either provider. It never switches providers.

Only the [web server](../selfhost/compose.web.yaml) receives these keys at runtime.
Only a Chat turn on the exact localhost pair uses the selected provider's key.
Chat keys do not enable background AI,
tools' own model calls, rewrites, embeddings, DM assistance or voice input.

**What leaves your machine.** The selected provider receives your message, recent
thread history (including shown or saved post text and IDs), system instructions,
date and time zone, PostMine Rules, saved habits, tool descriptions and any tool
results used in subsequent calls. Switching providers in a thread can share its
history with the new provider.

**Your provider can charge for multiple calls per turn**, including follow-ups
after tools run. PostMine records usage and places no spending cap on your provider
account. Set a budget with your provider. Local Chat turns use zero PostMine credits
even with an empty balance and no Polar setup. Tools keep their own permissions,
confirmations and costs. Creating or remixing a post can still require credits.
Chat allows 10 turns per user per minute. Without Redis, turns can overlap and Stop
only disconnects the client.
The server may keep running tools and spending tokens even when the panel says
“Answer stopped”.

The panel still refreshes the PostMine balance and can show upgrade options. It has
no provider key setup or model availability check. Image handling remains unverified.
Attachment paths, signed URLs or image data may reach the provider, and a remote
model may be unable to fetch an image from your local gateway.

### Dictation with Soniox

After setup, run `pnpm selfhost:configure soniox` to add or replace your Soniox key
at the hidden prompt. For file input, use
`pnpm selfhost:configure soniox --file /private/path/to/soniox.env`. Supply only
`SELFHOST_DICTATION_SONIOX_KEY` as one unquoted assignment in a regular `0600`
file outside the checkout. Use letters, digits and `._~+/=-` only. Keep the key out
of command arguments, logs and the extension.

Run `pnpm selfhost:configure soniox --remove` to remove the local entry. Changing this key
preserves Chat, the X app, the marked X data key and UTC limit, each account's read choice
and your input file. Revoke old keys separately with Soniox. Follow
the [cold backup](#cold-backup) procedure before and after changes, then run
`pnpm selfhost:up` to replace the running web environment. Restarting the existing
container keeps the old key. Setup and startup never contact Soniox or validate access.
Reopen [Integrations](#check-local-integrations) to check whether web received the key.

Sign in on the local website or unpacked Chrome extension and choose Dictate.
Microphone permission still applies. Only the exact `http://localhost:3004` site and
`http://localhost:54364` gateway use this key. Without it a new session returns
`503 dictation_unavailable` before contacting Soniox or replacing a current session.
Chat and hosted credentials cannot enable local dictation.

**What leaves your machine.** The server sends Soniox the user and request IDs to
obtain a single-use streaming key valid for starting one recording within 60 seconds.
The browser sends audio directly to Soniox for up to five minutes, along with a
dictionary that can include PostMine, your X display name and handle, and product names.
The browser sends the transcript and duration to your local web server. It returns
the original text even if Improve or Auto-translate is selected. Those toggles have
no effect locally, including with Chat configured. The server runs no rewrite or
translation, spends zero PostMine credits even at zero balance and awards no voice mission.

**Soniox can charge your account**, including for audio already sent before cancellation
or failure. PostMine sets no spending cap for Soniox. The X read limit covers only X.
Check usage with Soniox. Local spend
records count key requests and reported audio seconds, with no dollar price. Some
cancellations report zero duration. For an abandoned or superseded recording, the
server estimates elapsed time up to five minutes.

One web process tracks one current session per user. Starting another replaces it.
The seven-minute lease and replay checks use only IDs, time and state in memory.
A restart loses in-progress sessions and any unreported seconds. The dictation
service retains no recording or transcript for recovery. A failed completion
returns no replacement text and leaves the existing draft alone.

### X token refresh and reconnect

With the exact localhost pair above, a refresh and a reconnect of the same connected X account
share a lease in your local Postgres database. This works across web processes even if Redis
credentials are present. First connection has no account to lock. This lease covers only
X credentials. It does not configure X sign-in, the scheduler, rate limits or caches.

A busy caller waits up to 60 attempts, 150 ms apart. If the database cannot grant a lease,
PostMine stops before attempting a token refresh. The lease expires after 15 seconds. Locked token requests
have at most 10 seconds, leaving time to check ownership and save both tokens. A failed release
expires automatically. Do not delete the lease by hand.

X can rotate a refresh token before PostMine saves it. If the process dies in that gap,
the database cannot recover the new token. Reconnect X if the saved token is rejected.
PostMine stops waiting for the database write at lease expiry. The ownership check and save
are separate requests, so a write that has already reached Postgres can still finish late.

### Moving to another address

You can move to another machine or project while keeping both localhost URLs. Setup rejects
changes to either origin before starting containers. Restore the matching private file if it
refuses. Custom domains and external HTTPS are unsupported. A separate deployment would need
TLS and routing, new setup pins, a rebuilt web image with matching public URLs, CSP request and
image sources, Auth site URL, issuer, cookies and redirect allowlist, and registered provider
callbacks. Rebuild the extension with matching origins, manifest permissions, presence script
matches and the redirect URI for its actual ID. Verify sign-in and account connection separately.
If a restored session is rejected, sign in again. If the provider rejects a saved authorization,
manually reconnect the account through OAuth and verify its identity before re-enabling jobs.

## Recovery

* After a restore or rollback, complete the [restore checks](#restore-or-roll-back)
  before changing weekly slots. If any send remains unresolved or you cannot unschedule
  a sent or uncertain post, keep jobs off and leave slots unchanged. Never retry an uncertain send.
* If setup reports permissions, check ownership and run `chmod 600` on the named regular file.
  Keep the extension directory and both files free of symlinks.
* If an address differs, restore the exact entry above. Use one unquoted `NAME=value` per line.
  Comments and additional private settings are preserved. Only explicitly mapped fields reach services.
* An empty `SELFHOST_DICTATION_SONIOX_KEY=` in `.env.selfhost.local` blocks setup,
  startup and even `--remove`. Delete that entire assignment from the private file, keep mode
  `0600` and rerun `pnpm selfhost:setup`. Configure the key if needed, then run `pnpm selfhost:up`.
* For an extension mismatch, move its JSON aside privately, rerun setup and rebuild the unpacked extension.
  A missing JSON file is recreated from the validated private file. An existing JSON file alone cannot recover secrets.
* If a secret is lost or damaged, stop and restore the matching private backup before starting services.
  The password, signing secret, encryption key and job secret are independent random 32-byte hex strings.
  The anon and service role JWTs are signed with that signing secret and valid for 3650 days.
  Replacing the encryption key makes stored credentials unreadable. Setup never rotates or repairs secrets.
  If both files are missing, setup assumes a fresh install. Generate a new pair only for a new set of volumes.

## Environment reference

This table lists all 76 names in [the environment example](../.env.example). The first three rows cover the
six application inputs supplied by setup. The remaining rows are optional integrations, project selection, build metadata
or test controls. Leave them unset for the local baseline. A feature may still need a network service
when invoked, including readers that can call an external service without a key.

| Names | When read and by whom |
| --- | --- |
| `NEXT_PUBLIC_ORIGIN` | Build and runtime. SEO links, OAuth returns, email links and MCP discovery. The explicit site origin avoids the hosted canonical default in `seo-alternates.ts`. |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (`NEXT_PUBLIC_SUPABASE_ANON_KEY` in the self-host private file) | Build and runtime. CSP, proxy, browser and server clients, Auth, Storage uploads and extension verification. The key is a publishable key (`sb_publishable_...`); self-hosting uses the signed anon-role JWT. |
| `SUPABASE_SECRET_KEY` (`SUPABASE_SERVICE_ROLE_KEY` in the self-host private file), `CREDENTIALS_ENCRYPTION_KEY`, `CRON_SECRET` | Server runtime. Admin operations in `services/supabase.ts`, stored credentials and signing in `crypto.ts` and MCP, and authenticated jobs in `cron/auth.ts`. |
| `NEXT_PUBLIC_EXTENSION_URL` | Public build input for the optional store install prompt in `extension-availability.ts`. The unpacked build uses its own JSON. |
| `SPEND_ADMIN_USER_IDS`, `PRODUCT_LINK_ENABLED` | Server requests. Admin spend and library access default to nobody. The product link switch in `dashboard-flags.ts` defaults off. |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | Optional server-only pair from `pnpm selfhost:configure x`. In website mode it enables Supabase Auth's X provider and supplies direct X connection and token operations in `connections/x.ts` and `x-gateway/official.ts`. |
| `TWEETAPI_KEY` | Hosted X reads only. Ignored on the local origin pair. |
| `SELFHOST_X_PUBLISH_ENABLED` | Web only. Set to `1` for [real X publishing](#publishing-to-x). Absent by default. |
| `SELFHOST_X_DAILY_USD_CAP` | Optional positive daily USD limit for [X API author analysis](#server-prerequisite-for-paid-reads). Web only, shared by all accounts, no default. |
| `SELFHOST_TWITTERAPI_KEY`, `X_API_DAILY_CREDIT_CAP` | [Configure both](#optional-x-data-key) for web only. Local paid reads require owner confirmation and a daily limit on estimated credits. The global cap remains optional on hosted deployments. |
| `REPLIES_PROVIDER_RUN_CREDIT_CAP`, `REPLIES_PROVIDER_DAILY_CREDIT_CAP`, `REPLIES_PROVIDER_MAX_INFLIGHT` | X reads. `x-gateway/ledger.ts` applies optional run and account caps. `replies/provider-sync.ts` controls concurrency. |
| `THREADS_APP_SECRET` | Server requests. Retained deauthorization and deletion callbacks only. |
| `SELFHOST_CHAT_OPENAI_KEY`, `SELFHOST_CHAT_GOOGLE_KEY` | Optional server keys for [local text Chat](#chat-with-your-own-provider). Only `chat/models.ts` reads the selected key. |
| `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` | Hosted Chat and general AI requests in `services/openai.ts` and `services/google.ts`. Local Compose passes configured [general AI keys](#general-ai-and-gif-search) only to web at runtime. |
| `SELFHOST_DICTATION_SONIOX_KEY` | Optional [local dictation](#dictation-with-soniox) key for web only. Account reports its presence. The session route uses it to request a temporary key. |
| `SONIOX_API_KEY` | Hosted dictation only. `dictation/service.ts` mints a short-lived key for the browser. Local Compose leaves this unset. |
| `TYPESAFE_API_KEY` | Post Audit evaluator. Live Post Audit requires unscoped X reads, which the local key cannot authorize. The local production build keeps Post Audit unavailable. |
| `POST_AUDIT_DAILY_MAX_RUNS`, `POST_AUDIT_MONTHLY_MAX_USD_MICROS`, `POST_AUDIT_LIVE_PRICE_CREDIT_MICROS`, `POST_AUDIT_LIVE_PRICE_INPUT_TOKEN_NANOS` | Live audit admission. `post-audit-runs/live-cap.ts` requires both limits and both unit prices before admitting spend. |
| `PAGESPEED_API_KEY`, `SERPER_API_KEY`, `EXA_API_KEY` | SEO reports in `services/pagespeed.ts` and competitor discovery sources in `services/competitors.ts`. |
| `FIRECRAWL_API_KEY`, `TAVILY_API_KEY`, `JINA_API_KEY` | Site reading. The first two scrapers require credentials. `services/jina.ts` can issue a keyless request. |
| `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` | Hosted mail uses the API key and verifies inbound deliveries with the webhook secret. On self-host, the team inbox is disabled. [Inbound Resend](../src/lib/inbound-email.ts) returns HTTP 503 for `POST /api/inbound/resend` even with credentials configured. |
| `NEXT_PUBLIC_KLIPY_API_KEY` | Browser build. Optional GIF search in `gif-picker.tsx`. Photo storage uses the local Supabase inputs. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Shared limits, locks and caches. `services/upstash.ts` prefers the Upstash names over the KV aliases. The standard web container omits these inputs and uses [local rate limits](#local-rate-limits). The local X account lock always uses Postgres. |
| `NEXT_PUBLIC_POLAR_SERVER`, `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_DISCOUNT_ID_INTRO_FIRST_MONTH` | Public build-time server selection defaults to sandbox. The private SDK token, webhook verification and discount are read during billing operations. |
| `POLAR_PRODUCT_ID_STARTER_MONTHLY`, `POLAR_PRODUCT_ID_PRO_MONTHLY`, `POLAR_PRODUCT_ID_ADVANCED_MONTHLY` | Monthly catalog slots. `services/polar.ts` looks up each product ID by name at request time. |
| `POLAR_PRODUCT_ID_ULTRA_4K_MONTHLY`, `POLAR_PRODUCT_ID_ULTRA_10K_MONTHLY`, `POLAR_PRODUCT_ID_ULTRA_20K_MONTHLY`, `POLAR_PRODUCT_ID_ULTRA_50K_MONTHLY`, `POLAR_PRODUCT_ID_ULTRA_100K_MONTHLY` | Ultra monthly slots in the same runtime catalog. |
| `POLAR_PRODUCT_ID_STARTER_YEARLY`, `POLAR_PRODUCT_ID_PRO_YEARLY`, `POLAR_PRODUCT_ID_ULTRA_4K_YEARLY`, `POLAR_PRODUCT_ID_ULTRA_10K_YEARLY`, `POLAR_PRODUCT_ID_ULTRA_20K_YEARLY`, `POLAR_PRODUCT_ID_ULTRA_50K_YEARLY`, `POLAR_PRODUCT_ID_ULTRA_100K_YEARLY` | Yearly slots in the same runtime catalog. |
| `POLAR_PRODUCT_ID_TOPUP_400`, `POLAR_PRODUCT_ID_TOPUP_1000`, `POLAR_PRODUCT_ID_TOPUP_2000` | One-time credit pack slots in the same runtime catalog. |
| `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN`, `NEXT_PUBLIC_POSTHOG_HOST`, `NEXT_PUBLIC_ANALYTICS_EXCLUDE_USER_IDS` | Public build settings. `next.config.ts` derives rewrites from the host. The token gates PostHog capture and the browser checks exclusions. |
| `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID` | Build only. `posthog-sourcemaps.ts` needs both for source map uploads. |
| `NEXT_PUBLIC_RELEASE_SHA`, `NEXT_RUNTIME` | Build metadata. Next config derives the release for telemetry and Next supplies the instrumentation runtime. |
| `ADAPTERS_FAKE` | Test-only input read by the publishing registry and X adapters at runtime. Leave unset. |
| `COMPOSE_PROJECT_NAME` | Export this in the shell to select the Compose project and its startup and upgrade lock. The default is `postmine-local`. |
| `NEXT_PUBLIC_ENABLE_X`, `SCRAPECREATORS_API_KEY` | No active application reads. |
