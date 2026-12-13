'use client';




import { useEffect, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { dismissToast, notify } from '@/lib/toast';
import { PRODUCT_LIMIT, type Product, type ProductSite } from '@/lib/products/shared';

export type ProductPatch = Partial<Pick<Product, 'description' | 'audience' | 'problem' | 'updates' | 'alwaysLink'>>;
export type ProductsStatus = 'loading' | 'ready' | 'failed';
type ErrorKey = 'saveFailedToast' | 'loadFailedToast' | 'readFailedToast' | 'retry';

const PRODUCTS_LOAD_TOAST = 'dashboard-context-products-load';
const POLL_MS = 2_000;
const SAVE_DEBOUNCE_MS = 500;
const JSON_HEADERS = { 'content-type': 'application/json' };
const NO_PRODUCTS: Product[] = [];
/** The transport of /api/products, reads and writes. The website uses same-origin fetch; the extension hosts route it through the background API client. */
let transport: (path: string, init?: RequestInit) => Promise<Response> = (path, init) => fetch(path, init);
export function setProductsTransport(next: (path: string, init?: RequestInit) => Promise<Response>) {
  transport = next;
}

let products: Product[] = NO_PRODUCTS;
let status: ProductsStatus = 'loading';
/** The project the list belongs to (null = the user's default project). Set by the dashboard through useProductsScope. */
let scope: string | null = null;
/** Bumped on every scope change, so a response for an old project is dropped. */
let generation = 0;
let copy: (key: ErrorKey) => string = (key) => key;
let adding = false;
const listeners = new Set<() => void>();
let pollTimer: number | undefined;
/** Debounced text saves waiting to be sent, one entry per product. */
const queued = new Map<string, { patch: ProductPatch; timer: number }>();
/** Outstanding writes per product: queued or in flight. A product with any keeps its local copy on reload. */
const writes = new Map<string, number>();
/** The last write per product; the next write for the same product starts after it. */
const chains = new Map<string, Promise<void>>();

function emit() {
  listeners.forEach((listener) => listener());
}

function syncPolling() {
  const reading = products.some((product) => product.readStatus === 'reading');
  if (reading && pollTimer === undefined) pollTimer = window.setInterval(() => void load(), POLL_MS);
  if (!reading && pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function setProducts(next: Product[]) {
  products = next;
  emit();
  syncPolling();
}

/** The hook keeps the translated error copy current; the store never reads a locale itself. */
function setErrorCopy(next: (key: ErrorKey) => string) {
  copy = next;
}

function fail(key: ErrorKey) {
  notify({ type: 'error', title: copy(key) });
}

function query() {
  return scope ? `?project=${encodeURIComponent(scope)}` : '';
}

function hold(id: string) {
  writes.set(id, (writes.get(id) ?? 0) + 1);
}

function release(id: string) {
  const left = (writes.get(id) ?? 0) - 1;
  if (left > 0) writes.set(id, left);
  else writes.delete(id);
}

/** Loads the list. Products with an outstanding write keep the local copy; every other product takes the server's. */
async function load(): Promise<void> {
  const current = generation;
  try {
    const response = await transport(`/api/products${query()}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`products list ${response.status}`);
    const { products: fresh } = (await response.json()) as { products: Product[] };
    if (current !== generation) return;
    const local = new Map(products.map((product) => [product.id, product]));
    dismissToast(PRODUCTS_LOAD_TOAST);
    status = 'ready';
    setProducts(fresh.map((product) => {
      const mine = local.get(product.id);
      return mine && (writes.get(product.id) ?? 0) > 0 ? mine : product;
    }));
  } catch {
    if (current !== generation) return;
    status = 'failed';
    emit();
    notify({ type: 'error', id: PRODUCTS_LOAD_TOAST, title: copy('loadFailedToast'), duration: Infinity,
      action: { label: copy('retry'), onClick: () => { dismissToast(PRODUCTS_LOAD_TOAST); retryProducts(); } } });
  }
}

function setScope(next: string | null) {
  if (next === scope) return;
  scope = next;
  generation += 1;
  status = 'loading';
  setProducts(NO_PRODUCTS);
  void load();
}

/** One request to the API. A failure shows one toast and returns null. */
async function send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<Response | null> {
  try {
    const response = await transport(path, { method, headers: JSON_HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });
    if (response.ok) return response;
    fail(response.status === 429 ? 'readFailedToast' : 'saveFailedToast');
  } catch {
    fail('saveFailedToast');
  }
  return null;
}

/** Runs a write after the product's earlier writes. A failed write reloads the server copy, so the screen shows what was saved. */
function ordered(id: string, write: () => Promise<Response | null>): Promise<Response | null> {
  const done = (chains.get(id) ?? Promise.resolve()).then(write).then(async (response) => {
    release(id);
    if (!response) await load();
    return response;
  });
  chains.set(id, done.then(() => undefined));
  return done;
}

function replace(product: Product) {
  setProducts(products.map((item) => (item.id === product.id ? product : item)));
}

function flush(id: string) {
  const entry = queued.get(id);
  if (!entry) return;
  queued.delete(id);
  void ordered(id, () => send('PATCH', `/api/products/${id}`, entry.patch));
}

function queue(id: string, patch: ProductPatch, delay: number) {
  const entry = queued.get(id);
  if (entry) window.clearTimeout(entry.timer);
  else hold(id);
  queued.set(id, { patch: { ...entry?.patch, ...patch }, timer: window.setTimeout(() => flush(id), delay) });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (status === 'loading') void load();
  return () => { listeners.delete(listener); };
}

/** Adds a site: the API creates the row in reading state and reads it in the background. Null when the add is refused. */
export async function addProduct(site: ProductSite): Promise<string | null> {
  if (adding || products.length >= PRODUCT_LIMIT) return null;
  adding = true;
  try {
    const response = await send('POST', `/api/products${query()}`, { url: site.url });
    if (!response) {
      void load();
      return null;
    }
    const { product } = (await response.json()) as { product: Product };
    setProducts([...products, product]);
    return product.id;
  } finally {
    adding = false;
  }
}

/** Saves the given fields. Text is debounced; the Always link switch saves at once. */
export function editProduct(id: string, patch: ProductPatch) {
  setProducts(products.map((product) => (product.id === id ? { ...product, ...patch } : product)));
  queue(id, patch, 'alwaysLink' in patch ? 0 : SAVE_DEBOUNCE_MS);
}

export function setMainProduct(id: string) {
  setProducts(products.map((product) => ({ ...product, main: product.id === id })));
  hold(id);
  void ordered(id, () => send('PATCH', `/api/products/${id}`, { isMain: true }));
}

/** Removes a product; when it was Main, the next one by position is Main (the API does the same). */
export function removeProduct(id: string) {
  const entry = queued.get(id);
  if (entry) {
    window.clearTimeout(entry.timer);
    queued.delete(id);
    release(id);
  }
  const removed = products.find((product) => product.id === id);
  const rest = products.filter((product) => product.id !== id);
  if (removed?.main && rest.length > 0) rest[0] = { ...rest[0], main: true };
  setProducts(rest);
  hold(id);
  void ordered(id, () => send('DELETE', `/api/products/${id}`));
}

/** Re-reads the site: the card shows the reading skeleton until the server reports the read finished. */
export async function startRefresh(id: string) {
  setProducts(products.map((product) => (product.id === id ? { ...product, readStatus: 'reading' } : product)));
  hold(id);
  const response = await ordered(id, () => send('POST', `/api/products/${id}/refresh`));
  if (!response) return;
  const { product } = (await response.json()) as { product: Product };
  replace(product);
}

/** Loads the list again after a failed first load. */
export function retryProducts() {
  status = 'loading';
  emit();
  void load();
}

/** Sets the project the list belongs to. The dashboard calls it with the active project; onboarding with null (default). */
export function useProductsScope(projectId: string | null) {
  const t = useTranslations('dashboard.context.products');
  useEffect(() => {
    setErrorCopy(t);
    setScope(projectId);
  }, [projectId, t]);
}

/** The list for the current scope. Subscribing loads it when nothing has been read yet. */
export function useProducts(): Product[] {
  const t = useTranslations('dashboard.context.products');
  useEffect(() => {
    setErrorCopy(t);
  }, [t]);
  return useSyncExternalStore(subscribe, () => products, () => NO_PRODUCTS);
}

/** loading until the first list response, then ready, or failed when that response did not arrive (retry with retryProducts). */
export function useProductsStatus(): ProductsStatus {
  return useSyncExternalStore(subscribe, () => status, () => 'loading');
}
