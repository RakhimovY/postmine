


const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSpendAdminUserIds(raw: string | undefined): ReadonlySet<string> {
  if (raw === undefined) return new Set();
  const tokens = raw.split(',').map((token) => token.trim()).filter((token) => token !== '');
  if (tokens.some((token) => !UUID.test(token))) return new Set();
  return new Set(tokens.map((token) => token.toLowerCase()));
}

export function isSpendAdmin(userId: string, raw: string | undefined): boolean {
  return parseSpendAdminUserIds(raw).has(userId.toLowerCase());
}
