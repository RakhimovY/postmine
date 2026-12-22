FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts
COPY . .
# Never send an installation's keys to the builder. Next inlines public values.
RUN NEXT_PUBLIC_ORIGIN=http://localhost:3004 NEXT_PUBLIC_SUPABASE_URL=http://localhost:54364 \
    NEXT_PUBLIC_KLIPY_API_KEY=POSTMINE_LOCAL_KLIPY_PLACEHOLDER \
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=POSTMINE_LOCAL_ANON_PLACEHOLDER pnpm build && \
    rm -rf .next/cache && grep -rlF --include='*.js' -e POSTMINE_LOCAL_ANON_PLACEHOLDER -e POSTMINE_LOCAL_KLIPY_PLACEHOLDER .next/static .next/server > public-files
RUN rm -rf node_modules && pnpm install --prod --offline --frozen-lockfile --ignore-scripts

FROM base
ENV NODE_ENV=production PORT=3004
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json /app/next.config.ts /app/tsconfig.json /app/public-files /app/selfhost/start.mjs ./
COPY --from=build /app/src/lib/csp.ts /app/src/lib/klipy-hosts.ts /app/src/lib/posthog-shared.ts /app/src/lib/posthog-sourcemaps.ts ./src/lib/
COPY --from=build /app/src/i18n ./src/i18n
COPY --from=build /app/public ./public
COPY --from=build /app/content ./content
COPY --from=build --chown=node:node /app/.next ./.next
USER node
# Leave hostname unspecified so Next constructs localhost redirects.
CMD ["sh", "-c", "node start.mjs && exec node node_modules/next/dist/bin/next start"]
