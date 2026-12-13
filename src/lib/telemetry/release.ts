

export function telemetryRelease(): string | undefined {
  return process.env.NEXT_PUBLIC_RELEASE_SHA || undefined;
}
