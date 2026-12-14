import { describe, expect, it, vi } from 'vitest';

import { buildCsp } from './csp';
import {
  campaignFields,
  createGa4,
  GA4_ORIGIN,
  isGa4MeasurementId,
  marketingPath,
  referrerOrigin,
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
  };
  const ga4 = createGa4(measurementId, host);
  const pageViews = () => gtag.mock.calls.filter(([cmd, name]) => cmd === 'event' && name === 'page_view');
  return { ga4, state, host, gtag, pageViews };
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
    const host = { page: vi.fn(), accepted: vi.fn(() => true), load: vi.fn(), setDisabled: vi.fn() };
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
    ['/en/blog/x-bio-ideas', '/en/blog/x-bio-ideas'],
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
      page_location: 'https://postmine.tech/en/blog/x-bio-ideas',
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
    expect(sent).not.toContain('?');
    expect(sent).toContain('https://postmine.tech/en/pricing');
    expect(sent).toContain('https://mail.example.org');
  });

  it('sends safe UTM values as campaign fields and drops the rest', () => {
    expect(
      campaignFields('?utm_source=x_twitter&utm_medium=social&utm_campaign=launch.v1&utm_term=secret&utm_content=bio'),
    ).toEqual({ campaign_source: 'x_twitter', campaign_medium: 'social', campaign_name: 'launch.v1' });
    expect(campaignFields('?utm_source=me@example.com&utm_medium=' + 'a'.repeat(65))).toEqual({});
    expect(campaignFields('?utm_source=two%20words')).toEqual({});
  });

  it('sends campaign fields with the page view when UTMs are present', () => {
    const { ga4, gtag } = fixture({ search: '?utm_source=producthunt&utm_campaign=spring' });
    ga4.sync();
    expect(gtag).toHaveBeenCalledWith('set', 'campaign_source', 'producthunt');
    expect(gtag).toHaveBeenCalledWith('set', 'campaign_name', 'spring');
  });

  it.each([
    ['https://news.ycombinator.com/item?id=1', 'https://news.ycombinator.com'],
    ['http://blog.example.com/post#top', 'http://blog.example.com'],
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
