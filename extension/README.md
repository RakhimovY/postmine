# PostMine extension

## Local origins

For extension development, run the website and Supabase on the origins required by build-config.mjs. The local stack uses the ports below. The development defaults are 3000 and 54321.

- `websiteOrigin`: `http://localhost:3004`
- `supabaseOrigin`: `http://localhost:54364`

## Store build

Inputs come from the environment, never from the repository:

- `EXTENSION_STORE_SUPABASE_URL`: the production Supabase project URL, exactly `https://<20 lowercase letters/digits>.supabase.co` (no port, path, query, trailing dot or other host). Every localhost and loopback alias is refused by this shape.
- `EXTENSION_STORE_ANON_KEY`: the production publishable key (`sb_publishable_...`). A service-role or secret key is refused.
- `EXTENSION_STORE_KLIPY_API_KEY`: the public KLIPY key the website ships, so the composer GIF picker works in the store package. Required for the store build; the stand build keeps it optional.

A missing or invalid input fails the build and names the field; the value is never printed. Run `pnpm build:store` in `extension/`. The package needs the `zip` command.

## Build and load

- Use **Chrome 141 or newer**.
- Follow the [local setup guide](../docs/self-hosting.md) for the website and Supabase. If setup already generated `extension/config.local.json`, run just the last command.
  Keep it out of Git. For [optional GIF search](../docs/self-hosting.md#general-ai-and-gif-search), run `pnpm selfhost:configure klipy` with a public browser key and rerun setup before building. Keep server credentials out of the extension.
- `pnpm install --frozen-lockfile`
- `pnpm selfhost:setup`
- `pnpm --dir extension build`
  The first build downloads IBM Plex Mono from Google Fonts. Allow internet access for this command.
- Open `chrome://extensions`, enable **Developer mode**, choose **[Load unpacked](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world)** and select **`extension/dist/`**. After rebuilding, click **Reload** on that card to update the background worker too.
