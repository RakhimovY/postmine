'use client';




import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type CSSProperties } from 'react';

// Exact href from Product Hunt's official badge embed code for this product.
const PH_URL =
  'https://www.producthunt.com/products/postmine?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-postmine';
const PH_IMG =
  'https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1193203&theme=dark';
const NOONLAUNCH_URL = 'https://noonlaunch.com/product/postmine';
const NOONLAUNCH_IMG = 'https://noonlaunch.com/badges/postmine.svg';
const NICK_LAUNCHES_URL =
  'https://nicklaunches.com/products/postmine-2/?utm_source=postmine.tech&utm_medium=badge&utm_campaign=featured';
const NICK_LAUNCHES_IMG = 'https://nicklaunches.com/badges/featured-dark.png';
const SAASCITY_URL = 'https://saascity.io';
const SAASCITY_IMG = 'https://saascity.io/badges/featured-light.svg';
const VIBECODINGLIST_URL =
  'https://vibecodinglist.com/projects/postmine?utm_source=vcl_badge&utm_medium=builder_site&utm_campaign=listed_badge&utm_content=postmine';
const VIBECODINGLIST_IMG =
  'https://vibecodinglist.com/assets/embed-widget/featured-on-badge-dark.png';
const STARTUP_FAME_URL = 'https://startupfa.me/s/postmine-1?utm_source=postmine.tech';
const STARTUP_FAME_IMG = 'https://startupfa.me/badges/featured-badge.webp';
const SUBMIT_AI_TOOLS_URL = 'https://submitaitools.org';
const SUBMIT_AI_TOOLS_IMG = 'https://submitaitools.org/static_submitaitools/images/submitaitools.png';
const TURBO0_URL = 'https://turbo0.com/item/postmine';
const TURBO0_IMG = 'https://img.turbo0.com/badge-listed-light.svg';
const VERIFIED_DR_URL = 'https://verifieddr.com/website/postmine-tech';
const VERIFIED_DR_IMG = 'https://verifieddr.com/badge/postmine-tech-dark.svg?metric=truedr';
const STARTUP_FAST_URL = 'https://startupfa.st';
const STARTUP_FAST_IMG = 'https://www.startupfa.st/images/badges/powered-by-dark.svg';
const TWELVE_TOOLS_URL = 'https://twelve.tools';
const TWELVE_TOOLS_IMG = 'https://twelve.tools/badge2-dark.svg';
const FAZIER_URL = 'https://fazier.com/launches/postmine.tech';
const FAZIER_IMG =
  'https://fazier.com/api/v1//public/badges/launch_badges.svg?badge_type=featured&theme=light';
const DANG_URL = 'https://dang.ai';
const DANG_IMG = 'https://assets.dang.ai/badges/dang-verified-dark.png';
const FINDLY_URL = 'https://findly.tools/postmine?utm_source=postmine';
const FINDLY_IMG = 'https://findly.tools/badges/findly-tools-badge-light.svg';
const DOFOLLOW_URL = 'https://dofollow.tools';
const DOFOLLOW_IMG = 'https://dofollow.tools/badge/badge_light.svg';
const NEEED_URL = 'https://neeed.directory/products/postmine?utm_source=postmine';
const NEEED_IMG = 'https://neeed.directory/badges/neeed-badge-light.svg';
const CONFETTI_URL = 'https://confettisaas.com/saas/postmine-tech?ref=badge';
const CONFETTI_IMG = 'https://confettisaas.com/badge-light.svg';
const SEE_WHAT_NEW_AI_URL = 'https://www.seewhatnewai.com/';
const SEE_WHAT_NEW_AI_IMG = 'https://www.seewhatnewai.com/badges/listed-light.svg';
const AI_TOOLZ_DIR_URL = 'https://www.aitoolzdir.com';

export function ProductHuntBadge() {
  const t = useTranslations('landing.phBadge');
  const ref = useRef<HTMLDivElement>(null);
  const [copies, setCopies] = useState(2);
  useEffect(() => {
    const root = ref.current;
    const group = root?.querySelector<HTMLElement>('.ph-badges__group');
    if (!root || !group || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = group.getBoundingClientRect().width;
      if (width > 0) setCopies(Math.max(2, Math.ceil(root.clientWidth / width) + 1));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(group);
    measure();
    return () => observer.disconnect();
  }, []);
  const badges = [
    {
      href: PH_URL,
      src: PH_IMG,
      alt: t('alt'),
      width: 250,
      height: 54,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      href: NOONLAUNCH_URL,
      src: NOONLAUNCH_IMG,
      alt: t('noonlaunchAlt'),
      width: 220,
      height: 60,
      rel: 'dofollow',
    },
    {
      href: NICK_LAUNCHES_URL,
      src: NICK_LAUNCHES_IMG,
      alt: t('nickLaunchesAlt'),
      width: 244,
      height: 56,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: SAASCITY_URL,
      src: SAASCITY_IMG,
      alt: t('saascityAlt'),
      width: 150,
      height: 54,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: VIBECODINGLIST_URL,
      src: VIBECODINGLIST_IMG,
      alt: t('vibecodingListAlt'),
      width: 200,
      height: 51,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: STARTUP_FAME_URL,
      src: STARTUP_FAME_IMG,
      alt: t('startupFameAlt'),
      width: 171,
      height: 54,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: SUBMIT_AI_TOOLS_URL,
      src: SUBMIT_AI_TOOLS_IMG,
      alt: t('submitAiToolsAlt'),
      width: 200,
      height: 60,
      target: '_blank',
      rel: 'noopener',
      style: { borderRadius: 10 },
    },
    {
      href: TURBO0_URL,
      src: TURBO0_IMG,
      alt: t('turbo0Alt'),
      height: 54,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      href: VERIFIED_DR_URL,
      src: VERIFIED_DR_IMG,
      alt: t('verifiedDrAlt'),
      width: 220,
      height: 68,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: STARTUP_FAST_URL,
      src: STARTUP_FAST_IMG,
      alt: t('startupFastAlt'),
      title: 'Powered by Startup Fast',
      width: 150,
      height: 44,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: TWELVE_TOOLS_URL,
      src: TWELVE_TOOLS_IMG,
      alt: t('twelveToolsAlt'),
      width: 148,
      height: 40,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: FAZIER_URL,
      src: FAZIER_IMG,
      alt: t('fazierAlt'),
      width: 182,
      height: 43,
      target: '_blank',
    },
    {
      href: DANG_URL,
      src: DANG_IMG,
      alt: t('dangAlt'),
      width: 260,
      height: 94,
      target: '_blank',
      rel: 'dofollow noopener',
    },
    {
      href: FINDLY_URL,
      src: FINDLY_IMG,
      alt: t('findlyAlt'),
      width: 139,
      height: 44,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      href: DOFOLLOW_URL,
      src: DOFOLLOW_IMG,
      alt: t('dofollowAlt'),
      width: 153,
      height: 44,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      href: NEEED_URL,
      src: NEEED_IMG,
      alt: t('neeedAlt'),
      width: 139,
      height: 44,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: CONFETTI_URL,
      src: CONFETTI_IMG,
      alt: t('confettiAlt'),
      width: 250,
      height: 54,
      target: '_blank',
      rel: 'noopener',
    },
    {
      href: SEE_WHAT_NEW_AI_URL,
      src: SEE_WHAT_NEW_AI_IMG,
      alt: t('seeWhatNewAiAlt'),
      width: 224,
      height: 64,
      target: '_blank',
      rel: 'nofollow noopener',
    },
    {
      href: AI_TOOLZ_DIR_URL,
      text: 'AI Toolz Dir',
      alt: t('aiToolzAlt'),
      target: '_blank',
      rel: 'noopener',
    },
  ] as const;

  return (
    <div className="ph-badges pm-appear" ref={ref} style={{ '--badge-copies': copies } as CSSProperties}>
      <div className="ph-badges__track">
        {Array.from({ length: copies }, (_, index) => index > 0).map((duplicate, index) => (
          <div
            className="ph-badges__group"
            aria-hidden={duplicate || undefined}
            key={index}
          >
            {badges.map((badge) => (
              <a
                className={'text' in badge ? 'ph-badge ph-badge--text' : 'ph-badge'}
                href={badge.href}
                title={'title' in badge ? badge.title : undefined}
                target={'target' in badge ? badge.target : undefined}
                rel={'rel' in badge ? badge.rel : undefined}
                aria-label={badge.alt}
                tabIndex={duplicate ? -1 : undefined}
                key={badge.href}
              >
                {'text' in badge ? badge.text : (
                  /* eslint-disable-next-line @next/next/no-img-element -- vendor directory badge; preserving the remote widget is part of its embed contract */
                  <img
                    src={badge.src}
                    alt={badge.alt}
                    width={'width' in badge ? badge.width : undefined}
                    height={badge.height}
                    loading="lazy"
                    style={'style' in badge ? badge.style : undefined}
                  />
                )}
              </a>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
