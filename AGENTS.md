# Contributor and agent guide

This file explains how to work in this repository, for people and coding agents. Setup, environment variables and self-hosting are in [README.md](README.md#local-development). This file does not repeat them.

## Where things are

- [README.md](README.md): what PostMine is, the quick start and local development.
- [docs/self-hosting.md](docs/self-hosting.md), [docs/local-jobs.md](docs/local-jobs.md) and [docs/local-access.md](docs/local-access.md): self-hosting, the scheduler and local AI access.
- [extension/README.md](extension/README.md): building and loading the Chrome extension.
- [DESIGN.md](DESIGN.md): UI rules, shared components, tokens and themes.
- [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES): licensing.

## Branches and pull requests

- Branch every task from `preview`, and open its pull request into `preview`. This includes fixes to a task that is already open.
- `main` changes only through a separate pull request from `preview` into `main`, after the changes have been reviewed on `preview`.
- Keep one change per pull request. Say what changed and why in the title and body.
- Do not commit secrets, `.env*.local` files or local configuration such as `extension/config.local.json`. [.gitignore](.gitignore) covers some of them; check `git status` before you commit.

## Checks

The public repository does not track GitHub Actions workflows. The checks you see on a pull request come from Vercel:

- `Vercel` is a commit status. It links to the Vercel deployment for the pull request head. Success means that Vercel built and deployed the branch with the `build` script in [package.json](package.json), which runs `node scripts/check-libvips-layout.mjs && next build`. It does not run the self-hosting tests or the extension build.
- `Vercel Preview Comments` is a check run from the Vercel GitHub integration. It posts the preview comment on the pull request. It does not test the code.

[vercel.json](vercel.json) turns on Git deployments for the `preview` and `main` branches and turns them off for all other branches.

Branch protection is not enabled on `preview` or `main`, so GitHub does not require any check to pass before a merge. Read the check list yourself before you merge.

A check that is missing, pending or failing is not a pass. If a pull request has no `Vercel` status, report that. Do not assume it succeeded.

Watch the checks on a pull request with:

```sh
gh pr checks <number> --watch
```

## Local commands

Run these from the repository root after the install step in [README.md](README.md#local-development). Each command is defined in [package.json](package.json) or in the file it names.

- `pnpm typecheck`: TypeScript check of the app (`tsc --noEmit`).
- `pnpm build`: the libvips layout check, then `next build`.
- `pnpm dev`: the development server (`next dev`).
- `pnpm exec vitest run --config selfhost/vitest.config.mjs selfhost/local-*.test.mjs selfhost/jobs.test.mjs`: the self-hosting unit tests, as [docs/local-access.md](docs/local-access.md) shows.
- `pnpm --dir extension typecheck` and `pnpm --dir extension build`: the extension typecheck and build, as [extension/README.md](extension/README.md#build-and-load) describes.

Run the checks that cover the files you changed. Run the full `pnpm build` when your change touches the app build, routing or configuration.

## Code rules

- Read the nearest doc before you change self-hosting, configuration or provider behavior.
- Do not write a second version of an existing component or helper. Find the one in the repository and reuse it.
- Follow [DESIGN.md](DESIGN.md) for every change to the interface.
- Never ask for, print or commit an API key, token or provider credential. Use the placeholders in [.env.example](.env.example).
