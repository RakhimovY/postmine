import 'server-only';



export function productLinkEnabled(value: string | undefined = process.env.PRODUCT_LINK_ENABLED): boolean {
  return value === '1' || value === 'true';
}
