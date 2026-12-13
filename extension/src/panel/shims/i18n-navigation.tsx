// Panel bundle only (build.mjs aliases @/i18n/navigation here): links and routes stay inside the panel's route owner.
import type { AnchorHTMLAttributes } from 'react';
import { panelNavigate } from '../panel-navigation';

export { redirect, usePathname, useRouter } from './next-navigation';

export function getPathname({ href }: { href: string }) {
  return href;
}

export function Link({ href, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return <a href={href} {...rest} onClick={(event) => { event.preventDefault(); panelNavigate(href); }}>{children}</a>;
}
