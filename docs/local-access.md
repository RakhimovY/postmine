# Local AI access

The local installation uses its configured providers for composer rewrites and remixes, reply generation and edits, and manual and scheduled Studio drafts. These actions need no PostMine subscription, Polar setup or credit balance. The operator still pays the providers. Model attempts use the existing spend recorder, including attempts whose output is rejected. Missing general model credentials stop these actions.

The server recognizes the configured local site and database pair through `isSelfHostOriginPair()`. Request headers, tool arguments and browser settings cannot select this path. The local dashboard and extension hide credit and upgrade controls. MCP reports local access and keeps daily limits. Chat rate limits, X read budgets, project ownership, tool permissions, writer leases and publishing permissions still apply.

## Database

For existing installations, follow the backup, shutdown and upgrade instructions in [Self-hosting](self-hosting.md) before restarting. Fresh replay and `pnpm selfhost:upgrade` install the same service-role-only function from `selfhost/studio.sql`. It checks the owner, locks the account and stores the manual draft and replay key together. Reusing a key and index with changed content fails. The hosted charge-and-save function remains separate.

Home's automatic reply preparation already reserves zero user units under its sponsored claim. Its receipts and projection still use the sponsored ledger. The scheduled post claim checks permanent ownership, timing, schedule state and pending dispatches without testing the owner's balance. Neither claim was changed. The extension uses the same server rewrite and reply handlers as the web app.

## Verification

Run from the repository root with dependencies installed.

```sh
pnpm exec vitest run --config selfhost/vitest.config.mjs selfhost/local-*.test.mjs selfhost/jobs.test.mjs
pnpm typecheck
pnpm --dir extension typecheck
```

The tests use synthetic model streams, X data and database responses. They check zero balance, spend events, missing credentials, hosted refusals with spoofed headers and flags, hosted manual charges, output validation, writer lease loss, duplicate drafts, MCP permissions and replay. Server-rendered controls cover the sidebar, billing deep link, Home banner and extension account menu.

On disposable local volumes, fresh replay and upgrade from the previous Studio draft binding schema both passed fingerprint verification and a repeated upgrade. On each volume, `selfhost/studio.test.sql` ran through psql with `ON_ERROR_STOP=1` and rolled back its fixtures. It checks save, replay, conflict, ownership, rollback after a failed key insert, function privileges and absence of credit requests. A separate concurrent service-role check returned one save and one replay for the same key. No live provider, payment or publishing calls were used.
