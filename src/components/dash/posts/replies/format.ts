

export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (value < 0) return String(value);
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${trimOneDecimal(value / 1_000)}K`;
  if (value < 1_000_000_000) return `${trimOneDecimal(value / 1_000_000)}M`;
  return `${trimOneDecimal(value / 1_000_000_000)}B`;
}

function trimOneDecimal(value: number): string {
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Calendar-day labels for loaded history; short elapsed times for today's messages. */




const PROVIDER_ENTITY = /&(amp|lt|gt|quot|#39);/g;

const PROVIDER_ENTITY_CHAR: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
};

export function decodeProviderText(value: string | null): string | null {
  if (value === null) return null;
  return value.replace(PROVIDER_ENTITY, (entity, key: string) => PROVIDER_ENTITY_CHAR[key] ?? entity);
}



export { stripLeadingAddressMention } from '@/lib/replies/display-text';

