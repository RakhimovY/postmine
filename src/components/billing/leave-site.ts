/**
 * Where a billing flow goes when it must leave the page: a provider checkout, and the billing refresh after a plan change.
 * The website navigates this tab and reloads it (defaults); the extension panel opens a new browser tab and refreshes its own billing reads.
 */
let leave = (url: string): void => { window.location.assign(url); };
let refresh = (): void => { window.location.reload(); };

export function leaveToCheckout(url: string): void {
  leave(url);
}

export function refreshBillingPage(): void {
  refresh();
}

export function setCheckoutNavigation(next: (url: string) => void): void {
  leave = next;
}

export function setBillingRefresh(next: () => void): void {
  refresh = next;
}
