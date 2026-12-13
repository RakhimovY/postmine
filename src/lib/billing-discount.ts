


/** Only percentage discounts are attached by PostMine (intro and founder codes). */
export type PercentageDiscountTerms = { basisPoints: number };

/** Discount amount in cents for one list price. Polar rounds half up on the exact product. */
export function percentageDiscountCents(listCents: number, basisPoints: number): number {
  // Same integer form as SQL: floor((2 x list x bp + 10000) / 20000) == round-half-up(list x bp / 10000).
  return Math.floor((2 * listCents * basisPoints + 10000) / 20000);
}

/** Net charge in cents for one list price under an optional percentage discount. */
export function expectedNetCents(listCents: number, discount: PercentageDiscountTerms | null): number {
  return discount ? listCents - percentageDiscountCents(listCents, discount.basisPoints) : listCents;
}
