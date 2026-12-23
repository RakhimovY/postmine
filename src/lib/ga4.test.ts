import { describe, expect, it, vi } from 'vitest';

import { buildCsp } from './csp';
import {
  campaignFields,
  clickEventName,
  createGa4,
  GA4_ORIGIN,
  isGa4MeasurementId,
  marketingPath,
  referrerOrigin,
  SELF_HOST_URL,
  type Ga4Page,
} from './ga4';

const ID = 'G-TEST123456';

/** Offline fixture: a fake browser page, consent flag, and gtag double. Nothing reaches Google. */
function fixture(page: Partial<Ga4Page> = {}, accepted = true, measurementId: string | undefined = ID) {
  const state = {
    accepted,
    page: { origin: GA4_ORIGIN, pathname: '/en/pricing', search: '', referrer: '', ...page } as Ga4Page,
  };
  const gtag = vi.fn();
  const host = {
    page: () => state.page,
    accepted: () => state.accepted,
    load: vi.fn(() => gtag),
    setDisabled: vi.fn(),
    onClick: vi.fn(),
  };
  const ga4 = createGa4(measurementId, host);
  const pageViews = () => gtag.mock.calls.filter(([cmd, name]) => cmd === 'event' && name === 'page_view');
  const events = (name: string) => gtag.mock.calls.filter(([cmd, n]) => cmd === 'event' && n === name);
  /** Simulates a click on a link whose resolved href is `href`, through the registered listener. */
  const click = (href: string) => {
    const handler = host.onClick.mock.calls[0]?.[0] as (href: string) => void;
    handler(href);
  };
  return { ga4, state, host, gtag, pageViews, events, click };
}

describe('opt-in and refusal', () => {
  it('loads and sends nothing without an accepted consent choice', () => {
    const { ga4, host, gtag } = fixture({}, false);
    ga4.sync();
    expect(host.load).not.toHaveBeenCalled();
    expect(host.setDisabled).not.toHaveBeenCalled();
    expect(gtag).not.toHaveBeenCalled();
  });

  it('loads once after accept and sends one sanitized page_view with automatic views and signals off', () => {
    const { ga4, host, gtag, pageViews } = fixture();
    ga4.sync();
    expect(host.load).toHaveBeenCalledTimes(1);
    expect(host.load).toHaveBeenCalledWith(ID);
    expect(gtag).toHaveBeenCalledWith('config', ID, {
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });
    expect(pageViews()).toEqual([
      [
        'event',
        'page_view',
        { page_location: 'https://postmine.tech/en/pricing', page_referrer: GA4_ORIGIN },
      ],
    ]);
  });
});

describe('hosted-only and configuration gates', () => {
  it.each([
    'http://localhost:3004',
    'http://127.0.0.1:3000',
    'https://preview-abc123.vercel.app',
    'https://www.postmine.tech',
    'http://postmine.tech',
    'chrome-extension://abcdefghijklmnop',
  ])('never loads from origin %s', (origin) => {
    const { ga4, host, gtag } = fixture({ origin });
    ga4.sync();
    expect(host.load).not.toHaveBeenCalled();
    expect(gtag).not.toHaveBeenCalled();
  });

  it.each(['', 'UA-12345678', 'G-abc', 'G-12', 'G-TEST 123456'])(
    'stays off for an invalid measurement id %j',
    (id) => {
      const { ga4, host } = fixture({}, true, id);
      ga4.sync();
      expect(host.load).not.toHaveBeenCalled();
    },
  );

  it('stays off when no measurement id is configured', () => {
    const host = { page: vi.fn(), accepted: vi.fn(() => true), load: vi.fn(), setDisabled: vi.fn(), onClick: vi.fn() };
    createGa4(undefined, host).sync();
    expect(host.load).not.toHaveBeenCalled();
    expect(host.setDisabled).not.toHaveBeenCalled();
  });

  it('accepts only G- measurement ids', () => {
    expect(isGa4MeasurementId('G-TEST123456')).toBe(true);
    expect(isGa4MeasurementId('G-ABC123')).toBe(true);
    expect(isGa4MeasurementId('g-test123456')).toBe(false);
  });
});

describe('public marketing paths', () => {
  it.each([
    ['/en', '/en'],
    ['/en/', '/en'],
    ['/en/pricing', '/en/pricing'],
    ['/en/blog', '/en/blog'],
    ['/en/blog/x-bio-ideas', '/en/blog'],
    ['/en/blog/john-smith', '/en/blog'],
    ['/en/docs/agents', '/en/docs/agents'],
    ['/en/twitter-roast', '/en/twitter-roast'],
    ['/en/x-circle', '/en/x-circle'],
  ])('%s is a marketing page', (pathname, expected) => {
    expect(marketingPath(pathname)).toBe(expected);
  });

  it.each([
    '/en/dashboard',
    '/en/onboarding',
    '/en/oauth/authorize',
    '/en/login',
    '/en/blog/My_Post',
    '/en/blog/a/b',
    '/en/blog/john.smith',
    '/en/docs/agents/x',
    '/api/posts',
    '/pricing',
  ])('%s is not a marketing page', (pathname) => {
    expect(marketingPath(pathname)).toBeNull();
  });

  it('does not load on an app route even when consent is accepted', () => {
    const { ga4, host, gtag } = fixture({ pathname: '/en/login' });
    ga4.sync();
    expect(host.load).not.toHaveBeenCalled();
    expect(gtag).not.toHaveBeenCalled();
  });
});

describe('revocation and client navigation', () => {
  it('turns GA off when consent is revoked and resumes after a new accept', () => {
    const { ga4, state, host, pageViews } = fixture();
    ga4.sync();
    state.accepted = false;
    ga4.sync();
    expect(host.setDisabled).toHaveBeenLastCalledWith(ID, true);
    expect(pageViews()).toHaveLength(1);

    state.accepted = true;
    ga4.sync();
    expect(host.setDisabled).toHaveBeenLastCalledWith(ID, false);
    expect(pageViews()).toHaveLength(2);
  });

  it('turns GA off on an app route reached by client navigation', () => {
    const { ga4, state, host, pageViews } = fixture();
    ga4.sync();
    state.page = { ...state.page, pathname: '/en/dashboard' };
    ga4.sync();
    expect(host.setDisabled).toHaveBeenLastCalledWith(ID, true);
    expect(pageViews()).toHaveLength(1);
  });

  it('sends one page_view per path and nothing for repeated syncs', () => {
    const { ga4, state, pageViews } = fixture();
    ga4.sync();
    ga4.sync();
    ga4.sync();
    expect(pageViews()).toHaveLength(1);

    state.page = { ...state.page, pathname: '/en/blog/x-bio-ideas' };
    ga4.sync();
    ga4.sync();
    expect(pageViews()).toHaveLength(2);
    expect(pageViews()[1][2]).toEqual({
      page_location: 'https://postmine.tech/en/blog',
      page_referrer: GA4_ORIGIN,
    });
  });

  it('keeps the real referrer domain only for the first view in the document', () => {
    const { ga4, state, pageViews } = fixture({ referrer: 'https://news.ycombinator.com/item?id=1' });
    ga4.sync();
    state.page = { ...state.page, pathname: '/en/docs', referrer: 'https://news.ycombinator.com/item?id=2' };
    ga4.sync();
    expect(pageViews()[0][2]).toMatchObject({ page_referrer: 'https://news.ycombinator.com' });
    expect(pageViews()[1][2]).toMatchObject({ page_referrer: GA4_ORIGIN });
  });
});

describe('sanitization', () => {
  it('never sends query text, hash or personal values in any hit', () => {
    const { ga4, gtag } = fixture({
      pathname: '/en/pricing',
      search: '?email=someone@example.com&token=abc123&utm_source=newsletter',
      referrer: 'https://mail.example.org/inbox/thread?user=someone',
    });
    ga4.sync();
    const sent = JSON.stringify(gtag.mock.calls);
    expect(sent).not.toContain('someone@example.com');
    expect(sent).not.toContain('abc123');
    expect(sent).not.toContain('inbox');
    expect(sent).not.toContain('mail.example');
    expect(sent).not.toContain('?');
    expect(sent).toContain('https://postmine.tech/en/pricing');
    expect(sent).toContain(`"page_referrer":"${GA4_ORIGIN}"`);
  });

  it('keeps only allowlisted UTM values and drops every other value', () => {
    expect(
      campaignFields('?utm_source=x&utm_medium=social&utm_campaign=selfhost_queue&utm_term=secret&utm_content=bio'),
    ).toEqual({ campaign_source: 'x', campaign_medium: 'social', campaign_name: 'selfhost_queue' });
    expect(campaignFields('?utm_source=reddit&utm_medium=referral')).toEqual({
      campaign_source: 'reddit',
      campaign_medium: 'referral',
    });
  });

  it.each([
    'utm_source=john.smith',
    'utm_medium=john.smith',
    'utm_campaign=john.smith',
    'utm_source=me@example.com',
    'utm_source=X',
    'utm_source=x%20',
    'utm_campaign=selfhost_queue2',
    'utm_campaign=launch',
    'utm_medium=' + 'a'.repeat(65),
  ])('drops the disallowed identifier in %s', (query) => {
    expect(campaignFields(`?${query}`)).toEqual({});
    expect(JSON.stringify(campaignFields(`?${query}`))).not.toContain('john');
  });

  it('sends allowlisted campaign fields with the page view and no others', () => {
    const { ga4, gtag } = fixture({ search: '?utm_source=x&utm_campaign=john.smith' });
    ga4.sync();
    expect(gtag).toHaveBeenCalledWith('set', 'campaign_source', 'x');
    expect(gtag).not.toHaveBeenCalledWith('set', 'campaign_name', expect.anything());
    expect(JSON.stringify(gtag.mock.calls)).not.toContain('john');
  });

  it('drops arbitrary blog slugs and referrer identifiers', () => {
    const { ga4, gtag } = fixture({
      pathname: '/en/blog/john-smith',
      referrer: 'https://john.smith.example/profile',
    });
    ga4.sync();
    expect(JSON.stringify(gtag.mock.calls)).not.toContain('john');
    expect(gtag).toHaveBeenCalledWith('set', 'page_location', 'https://postmine.tech/en/blog');
    expect(gtag).toHaveBeenCalledWith('set', 'page_referrer', GA4_ORIGIN);
  });

  it.each([
    ['https://news.ycombinator.com/item?id=1', 'https://news.ycombinator.com'],
    ['http://www.github.com/x#y', 'https://github.com'],
    ['https://www.reddit.com/r/saas?utm=1', 'https://reddit.com'],
    ['https://john.smith.example/profile', GA4_ORIGIN],
    ['https://mail.google.com/mail/u/0', GA4_ORIGIN],
    ['http://blog.example.com/post#top', GA4_ORIGIN],
    ['', GA4_ORIGIN],
    ['not a url', GA4_ORIGIN],
    ['javascript:alert(1)', GA4_ORIGIN],
    ['https://postmine.tech/en/pricing?x=1', GA4_ORIGIN],
  ])('reduces referrer %j to its domain', (referrer, expected) => {
    expect(referrerOrigin(referrer)).toBe(expected);
  });
});

describe('content security policy', () => {
  it('allows the Google Analytics script and hits', () => {
    const csp = buildCsp({ isDev: false });
    const directive = (name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';
    expect(directive('script-src')).toContain('https://www.googletagmanager.com');
    expect(directive('connect-src')).toContain('https://*.google-analytics.com');
    expect(directive('connect-src')).toContain('https://*.analytics.google.com');
    expect(directive('img-src')).toContain('https://www.google-analytics.com');
  });
});

describe('load order and ads', () => {
  it('sets the sanitized page fields before config, with signals and ads off in config', () => {
    const { ga4, gtag } = fixture({ search: '?utm_source=x', referrer: 'https://news.ycombinator.com/item?id=1' });
    ga4.sync();
    const order = gtag.mock.calls.map(([cmd, a]) => (cmd === 'set' ? `set:${String(a)}` : String(cmd)));
    expect(order.indexOf('js')).toBe(0);
    expect(order.indexOf('set:page_location')).toBeLessThan(order.indexOf('config'));
    expect(order.indexOf('set:page_referrer')).toBeLessThan(order.indexOf('config'));
    expect(order.indexOf('set:campaign_source')).toBeLessThan(order.indexOf('config'));
    expect(order.indexOf('config')).toBeLessThan(order.indexOf('event'));
    expect(gtag).toHaveBeenCalledWith('set', 'page_location', 'https://postmine.tech/en/pricing');
    expect(gtag).toHaveBeenCalledWith('set', 'page_referrer', 'https://news.ycombinator.com');
    expect(gtag).toHaveBeenCalledWith('config', ID, expect.objectContaining({
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    }));
  });
});

describe('click events', () => {
  it('registers exactly one click listener across repeated syncs', () => {
    const { ga4, host } = fixture();
    ga4.sync();
    ga4.sync();
    ga4.sync();
    expect(host.onClick).toHaveBeenCalledTimes(1);
  });

  it('fires login_intent once for the sign-in link on a marketing page, with no parameters', () => {
    const { ga4, click, gtag, events } = fixture({ pathname: '/en' });
    ga4.sync();
    click('https://postmine.tech/en/login');
    expect(events('login_intent')).toEqual([['event', 'login_intent']]);
    expect(gtag).toHaveBeenLastCalledWith('event', 'login_intent');
  });

  it('fires login_intent for the X Circle sign-in link and no other next value', () => {
    const { ga4, click, events } = fixture({ pathname: '/en/x-circle' });
    ga4.sync();
    click('https://postmine.tech/en/login?next=%2Fen%2Fdashboard%3Ffrom%3Dx-circle');
    click('https://postmine.tech/en/login?next=%2Fen%2Fdashboard%3Ffrom%3Dother');
    click('https://postmine.tech/en/login?next=%2Fen%2Fdashboard%3Ffrom%3Dx-circle&extra=1');
    click('https://postmine.tech/en/login?next=%2Fen%2Fdashboard%3Ffrom%3Dx-circle#top');
    expect(events('login_intent')).toEqual([['event', 'login_intent']]);
  });

  it('fires self_host_click once for the exact quick-start URL', () => {
    const { ga4, click, events } = fixture({ pathname: '/en/pricing' });
    ga4.sync();
    click(SELF_HOST_URL);
    expect(events('self_host_click')).toEqual([['event', 'self_host_click']]);
  });

  it('does not fire for the plain repo link, other GitHub or site links, or login with a query', () => {
    const { ga4, click, events, gtag } = fixture({ pathname: '/en' });
    ga4.sync();
    const before = gtag.mock.calls.length;
    click('https://github.com/RakhimovY/postmine');
    click('https://github.com/RakhimovY/postmine#quick-start-old');
    click('https://github.com/RakhimovY');
    click('https://postmine.tech/en/pricing');
    click('https://postmine.tech/en/login?next=/en/dashboard');
    click('https://postmine.tech/en/login#top');
    click('https://example.com/en/login');
    expect(events('login_intent')).toEqual([]);
    expect(events('self_host_click')).toEqual([]);
    expect(gtag.mock.calls.length).toBe(before);
  });

  it('never fires on the authenticated dashboard', () => {
    const { ga4, state, click, events } = fixture({ pathname: '/en/dashboard' });
    ga4.sync();
    click('https://postmine.tech/en/login');
    click(SELF_HOST_URL);
    expect(events('login_intent')).toEqual([]);
    expect(events('self_host_click')).toEqual([]);
    expect(state.page.pathname).toBe('/en/dashboard');
  });

  it('fires nothing without consent, and nothing after revocation', () => {
    const refused = fixture({ pathname: '/en' }, false);
    refused.ga4.sync();
    refused.click('https://postmine.tech/en/login');
    expect(refused.host.load).not.toHaveBeenCalled();
    expect(refused.events('login_intent')).toEqual([]);

    const revoked = fixture({ pathname: '/en' });
    revoked.ga4.sync();
    revoked.state.accepted = false;
    revoked.click(SELF_HOST_URL);
    expect(revoked.host.setDisabled).toHaveBeenLastCalledWith(ID, true);
    expect(revoked.events('self_host_click')).toEqual([]);
  });

  it('follows SPA navigation: fires on marketing pages and stops on app routes', () => {
    const { ga4, state, click, events, pageViews } = fixture({ pathname: '/en/pricing' });
    ga4.sync();
    click(SELF_HOST_URL);
    expect(events('self_host_click')).toHaveLength(1);

    state.page = { ...state.page, pathname: '/en/dashboard' };
    click('https://postmine.tech/en/login');
    click(SELF_HOST_URL);
    expect(events('self_host_click')).toHaveLength(1);
    expect(events('login_intent')).toEqual([]);

    state.page = { ...state.page, pathname: '/en/blog/x-bio-ideas' };
    click('https://postmine.tech/en/login');
    expect(events('login_intent')).toHaveLength(1);
    // The click on the new page first sent its own page_view, exactly once.
    expect(pageViews()).toHaveLength(2);
  });

  it('a click on a marketing page sends the missing page view first, once', () => {
    const { ga4, state, click, pageViews } = fixture({ pathname: '/en/pricing' });
    ga4.sync();
    state.page = { ...state.page, pathname: '/en/docs' };
    click('https://postmine.tech/en/login');
    click('https://postmine.tech/en/login');
    expect(pageViews()).toHaveLength(2);
  });
});

describe('blog articles share one sanitized location but stay distinct navigations', () => {
  const ARTICLE_A = 'launch-notes-2026';
  const ARTICLE_B = 'how-to-grow-quietly';
  const go = (state: { page: Ga4Page }, pathname: string, search = '') => {
    state.page = { ...state.page, pathname, search };
  };

  it('reports index -> article A -> B -> A -> index as five navigations, all as /en/blog', () => {
    const { ga4, state, pageViews, gtag } = fixture({ pathname: '/en/blog' });
    ga4.sync();
    for (const pathname of [`/en/blog/${ARTICLE_A}`, `/en/blog/${ARTICLE_B}`, `/en/blog/${ARTICLE_A}`, '/en/blog']) {
      go(state, pathname);
      ga4.sync();
    }
    expect(pageViews()).toHaveLength(5);
    for (const [, , params] of pageViews()) {
      expect(params).toMatchObject({ page_location: 'https://postmine.tech/en/blog' });
    }
    const sent = JSON.stringify(gtag.mock.calls);
    expect(sent).not.toContain(ARTICLE_A);
    expect(sent).not.toContain(ARTICLE_B);
  });

  it('sends nothing for a repeated sync on the same article', () => {
    const { ga4, state, pageViews } = fixture({ pathname: `/en/blog/${ARTICLE_A}` });
    ga4.sync();
    ga4.sync();
    go(state, `/en/blog/${ARTICLE_A}/`);
    ga4.sync();
    expect(pageViews()).toHaveLength(1);
  });

  it('sends nothing when only the query changes on the same page', () => {
    const { ga4, state, pageViews } = fixture({ pathname: `/en/blog/${ARTICLE_A}` });
    ga4.sync();
    go(state, `/en/blog/${ARTICLE_A}`, '?utm_source=x&email=someone@example.com');
    ga4.sync();
    expect(pageViews()).toHaveLength(1);
  });

  it('fires clicks without a repeated page view, and a click after navigation sends that view first', () => {
    const { ga4, state, click, events, pageViews } = fixture({ pathname: `/en/blog/${ARTICLE_A}` });
    ga4.sync();
    click('https://postmine.tech/en/login');
    click(SELF_HOST_URL);
    expect(events('login_intent')).toHaveLength(1);
    expect(events('self_host_click')).toHaveLength(1);
    expect(pageViews()).toHaveLength(1);

    go(state, `/en/blog/${ARTICLE_B}`);
    click(SELF_HOST_URL);
    expect(pageViews()).toHaveLength(2);
    expect(events('self_host_click')).toHaveLength(2);
  });

  it('turns off on revocation, and a new accept reports the current article once', () => {
    const { ga4, state, host, click, events, pageViews } = fixture({ pathname: `/en/blog/${ARTICLE_A}` });
    ga4.sync();
    state.accepted = false;
    ga4.sync();
    expect(host.setDisabled).toHaveBeenLastCalledWith(ID, true);
    click('https://postmine.tech/en/login');
    expect(events('login_intent')).toEqual([]);

    state.accepted = true;
    ga4.sync();
    ga4.sync();
    expect(pageViews()).toHaveLength(2);
    expect(host.setDisabled).toHaveBeenLastCalledWith(ID, false);
  });

  it('never passes an article slug to gtag, in any call', () => {
    const { ga4, state, click, gtag } = fixture({ pathname: `/en/blog/${ARTICLE_A}`, referrer: `https://x.com/${ARTICLE_B}` });
    ga4.sync();
    go(state, `/en/blog/${ARTICLE_B}`);
    ga4.sync();
    click(SELF_HOST_URL);
    const sent = JSON.stringify(gtag.mock.calls);
    expect(sent).not.toContain(ARTICLE_A);
    expect(sent).not.toContain(ARTICLE_B);
  });
});
