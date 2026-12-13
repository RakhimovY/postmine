// Panel bundle only (build.mjs aliases next/navigation here): the panel's own route owner replaces the Next router.
import { panelNavigate } from '../panel-navigation';

const router = {
  push: panelNavigate,
  replace: panelNavigate,
  back: () => history.back(),
  forward: () => history.forward(),
  refresh: () => {},
  prefetch: () => {},
};

export function useRouter() {
  return router;
}

export function usePathname() {
  return location.pathname;
}

export function useSearchParams() {
  return new URLSearchParams(location.search);
}

export function redirect(href: string) {
  panelNavigate(href);
}

export function notFound(): never {
  throw new Error('not_found');
}
