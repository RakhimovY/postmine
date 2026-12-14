# Run local jobs

Start the [local website](self-hosting.md) first. Check queued posts before
starting jobs. **If web has `SELFHOST_X_PUBLISH_ENABLED=1`, starting this
command also starts the publish tick and can send due posts to X.**

From the same checkout with the same local Docker context and Compose project,
keep this running in a separate terminal:

```sh
pnpm selfhost:jobs
```

Installation and Compose startup leave the scheduler off. The command prints
the enabled modes. Press Ctrl+C to stop scheduling and let outstanding requests
finish. Stop jobs before backup, restore or upgrade. Restart the command after
recreating web. Only one runner can hold the lock in the web container.

The first check is at the next minute boundary. All times are UTC.

| Job | Time | Requirement |
| --- | --- | --- |
| Spend rollup | 01:30 daily | Local database |
| Studio retention | 03:15 daily | Local database |
| Expired circle shares | 04:00 daily | Local database |
| Token health | 06:00 daily | Local database |
| Publish | Every minute | Web publish switch above |
| X analytics | Top of each hour | `--analytics` |
| Studio writers | Every five minutes | `--writers` |

The runner skips missed minutes and any route with a request still running.
It never retries. Routes can themselves process pending work, including posts
already due. Check uncertain publishing outcomes before restarting.

## Optional paid work

Pass either flag or both on each start. These jobs can spend money.

```sh
pnpm selfhost:jobs --analytics
pnpm selfhost:jobs --writers
```

* Analytics requires the web server's configured `SELFHOST_TWITTERAPI_KEY`
  and positive `X_API_DAILY_CREDIT_CAP`. The existing account choice and
  spend checks still apply. Skipping analytics also skips its purge.
* Writers require [general AI](self-hosting.md#general-ai-and-gif-search) in web.
  Run `pnpm selfhost:configure ai-openai` and `pnpm selfhost:up` before starting them. A dedicated Chat key cannot enable writers.
  Authors writers also need authorized X reads. Existing route checks apply.

If a requested mode lacks required configuration, the command exits before
scheduling any jobs. Never put keys on the command line. The runner reads
`CRON_SECRET` inside web and sends authenticated GETs only to loopback on
port 3004. It rejects redirects and reports route and HTTP status or a generic
request failure. A successful HTTP status alone cannot confirm a post was sent.

Billing reconciliation needs a payment provider, library refresh needs
external collection, and product updates fetch external sites. All three
stay excluded. The runner enables no email delivery.
