import type { AiProduct } from './types';

/**
 * The PITCH block of one Pitch request, built from the Main product (the USER'S PRODUCTS block carries the data).
 * Null when the author has no ready Main product: the caller refuses the request (no_product) before any model call.
 */
export function pitchBlock(products: AiProduct[]): string | null {
  const main = products.find((product) => product.main);
  if (!main) return null;
  const url = main.alwaysLink
    ? `Always include the Main product URL ${JSON.stringify(main.url)}.`
    : 'Include the Main product URL only when the target post explicitly asks for a link (for example "drop your link" or "share your link"); otherwise use the product name without a URL.';
  return [
    `PITCH (the Main product is ${JSON.stringify(main.name ?? main.url)}; its data is in USER'S PRODUCTS, never invent beyond it):`,
    'Anchor on the target post or thread and on the author\'s draft. Find the one concrete link between the conversation and the product\'s problem, audience, description or a recent update, and work the product in through that link, in the author\'s voice and the chosen tone.',
    'Keep the platform length limit. No hard-sell phrases (no calls to action, "check it out", "sign up", "don\'t miss out", "game-changer"). Use only facts from the product data.',
    url,
    'If nothing in the conversation relates to the product, write a soft, honest bridge that answers the post instead of an ad.',
  ].join('\n');
}
