/** Canonicalize a human-entered project address before URL validation or submission. */
export function normalizeProjectUrl(input: string): string {
  const trimmed = input.trim();
  const bareHostWithPort =
    /^(?:[a-z\d-]+\.)+[a-z\d-]+:\d+(?:[/?#]|$)/i.test(trimmed);
  return !bareHostWithPort && /^[a-z][a-z\d+.-]*:/i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
}
