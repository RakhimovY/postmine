


export type PostHogSourcemapEnv = {
  POSTHOG_PERSONAL_API_KEY?: string;
  POSTHOG_PROJECT_ID?: string;
  NEXT_PUBLIC_POSTHOG_HOST?: string;
};

const INGEST_HOST_RE = /^https:\/\/([a-z]{2,8})\.i\.posthog\.com$/i;

/** The API host for a configured ingestion host, e.g. `https://eu.i.posthog.com` -> `https://eu.posthog.com`. */
export function posthogUploadHost(ingestHost: string | undefined): string | undefined {
  const host = ingestHost?.trim().replace(/\/+$/, '');
  if (!host) return undefined;
  const match = INGEST_HOST_RE.exec(host);
  return match ? `https://${match[1]}.posthog.com` : host;
}

/** Upload only when BOTH the personal key and the project id are present; otherwise nothing is uploaded. */
export function posthogSourcemapOptions(env: PostHogSourcemapEnv) {
  const personalApiKey = env.POSTHOG_PERSONAL_API_KEY?.trim() ?? '';
  const projectId = env.POSTHOG_PROJECT_ID?.trim() ?? '';
  return {
    personalApiKey,
    projectId: projectId || undefined,
    host: posthogUploadHost(env.NEXT_PUBLIC_POSTHOG_HOST),
    sourcemaps: { enabled: personalApiKey.length > 0 && projectId.length > 0 },
  };
}
