

export function loginThenCheckoutHref(plan: string, interval: 'monthly' | 'yearly' = 'monthly'): string {
  const next = `/en/dashboard?checkout=${encodeURIComponent(plan)}&interval=${interval}`;
  return `/login?next=${encodeURIComponent(next)}`;
}
