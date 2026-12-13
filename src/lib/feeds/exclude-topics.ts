


import type { ExcludeTopic } from './presets';

export interface ExcludeTopicInput {
  text: string;
  hashtags: readonly string[];
  cashtags: readonly string[];
  urls: readonly string[];
  possiblySensitive: boolean;
}

/** Whole-word, case-insensitive alternation over literal phrases (spaces match any whitespace). */
function vocabulary(phrases: readonly string[]): RegExp {
  const body = phrases
    .map((phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'))
    .join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`, 'iu');
}

const CRYPTO_TICKERS: Record<string, true> = {
  BTC: true, ETH: true, SOL: true, XRP: true, DOGE: true, ADA: true, BNB: true, USDT: true,
  USDC: true, SHIB: true, PEPE: true, AVAX: true, DOT: true, MATIC: true, LINK: true, TRX: true,
  TON: true, LTC: true, ARB: true, SUI: true, APT: true, WIF: true, BONK: true, XLM: true, HBAR: true,
};

const CRYPTO_WORDS = vocabulary([
  'crypto', 'cryptos', 'cryptocurrency', 'cryptocurrencies', 'bitcoin', 'bitcoins', 'ethereum',
  'solana', 'dogecoin', 'altcoin', 'altcoins', 'stablecoin', 'stablecoins', 'memecoin',
  'memecoins', 'meme coin', 'meme coins', 'shitcoin', 'shitcoins', 'web3', 'nft', 'nfts',
  'defi', 'blockchain', 'blockchains', 'airdrop', 'airdrops', 'tokenomics', 'token sale',
  'token launch', 'token presale', 'presale', 'hodl', 'degen', 'degens', 'onchain',
  'on-chain', 'yield farming', 'rug pull', 'pump.fun', 'dexscreener',
  'binance', 'coinbase', 'metamask', 'opensea', 'satoshi',
]);

const CRYPTO_HOSTS = /(?:^|\.)(?:pump\.fun|dexscreener\.com|binance\.com|coinbase\.com|opensea\.io|metamask\.io|raydium\.io|uniswap\.org|jup\.ag)$/i;

const POLITICS_WORDS = vocabulary([
  'politics', 'political', 'politician', 'politicians', 'geopolitics', 'election', 'elections',
  'electoral', 'ballot', 'ballots', 'midterms', 'impeach', 'impeachment', 'senate', 'senator',
  'senators', 'congressman', 'congresswoman', 'congressional', 'parliament', 'white house',
  'kremlin', 'capitol hill', 'democrats', 'republicans', 'democratic party', 'republican party',
  'gop', 'maga', 'rino', 'labour party', 'tory', 'tories', 'left-wing', 'right-wing',
  'far-left', 'far-right', 'leftist', 'leftists', 'libtard', 'libtards', 'trump', 'biden',
  'kamala', 'obama', 'putin', 'zelensky', 'zelenskyy', 'xi jinping', 'netanyahu', 'modi',
  'macron', 'starmer', 'trudeau', 'erdogan', 'milei',
]);

const NSFW_WORDS = vocabulary([
  'nsfw', 'porn', 'porno', 'pornography', 'nude', 'nudes', 'nudity', 'onlyfans', 'xxx',
  'sex tape', 'sexting', 'hentai', 'fetish', 'camgirl',
]);

const NSFW_HOSTS = /(?:^|\.)(?:onlyfans\.com|pornhub\.com|xvideos\.com|fansly\.com)$/i;

const SELFPROMO_WORDS = vocabulary([
  'link in bio', 'link in my bio', 'dm me', 'dm for', 'dms open', 'use my code', 'use code',
  'discount code', 'promo code', 'coupon code', 'affiliate', 'affiliate link', 'check out my',
  'follow and rt', 'follow and retweet', 'follow + rt', 'like and retweet', 'like and rt',
  'like + rt', 'rt to win', 'retweet to win',
]);

/** "giveaway" is self-promotion only together with an engagement ask. */
const GIVEAWAY = vocabulary(['giveaway', 'giving away']);
const ENGAGEMENT_ASK = vocabulary(['follow', 'rt', 'retweet', 'like', 'tag', 'repost']);

const MAX_HASHTAGS = 5;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function matchExcludedTopics(post: ExcludeTopicInput): ExcludeTopic[] {
  const hashtagText = post.hashtags.join(' ');
  const text = `${post.text} ${hashtagText}`;
  const hosts = post.urls.map(hostOf).filter((host): host is string => host !== null);
  const matched: ExcludeTopic[] = [];

  if (
    post.cashtags.some((tag) => CRYPTO_TICKERS[tag.toUpperCase()] === true)
    || CRYPTO_WORDS.test(text)
    || hosts.some((host) => CRYPTO_HOSTS.test(host))
  ) matched.push('crypto');

  if (POLITICS_WORDS.test(text)) matched.push('politics');

  if (post.possiblySensitive || NSFW_WORDS.test(text) || /(?:^|\s)18\+(?!\S)/.test(post.text)
    || hosts.some((host) => NSFW_HOSTS.test(host))) matched.push('nsfw');

  if (
    SELFPROMO_WORDS.test(post.text)
    || (GIVEAWAY.test(post.text) && ENGAGEMENT_ASK.test(post.text))
    || post.hashtags.length > MAX_HASHTAGS
  ) matched.push('selfpromo');

  return matched;
}
