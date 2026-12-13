import { PublicFrame } from '@/components/public/public-frame';
import { Reveal } from '@/components/public/reveal';
import { ClickSpark } from '@/components/ui/click-spark';
import { Preloader } from './preloader';
import { PRELOADER_PREPAINT_SCRIPT } from './preloader-session';
import { LandingHero } from './landing-hero';
import { ProductHuntBadge } from './product-hunt-badge';
import { FeaturesBento } from './feature-variants/feature-variants';
import { CompetitorCompare } from './competitor-compare';
import { Pricing, Faq, FinalCta } from './landing-sections';
import s from './landing-page.module.css';



export function LandingPage() {
  return (
    <PublicFrame label="Landing" bottom={<ProductHuntBadge />}>
      <script dangerouslySetInnerHTML={{ __html: PRELOADER_PREPAINT_SCRIPT }} />
      <Preloader />
      <Reveal />
      <ClickSpark />
      <div className="scroll-progress" />

      <main id="top" className={s.main}>
        <LandingHero />
        <FeaturesBento />
        <CompetitorCompare />
        <Pricing />
        <Faq />
        <FinalCta />
      </main>
    </PublicFrame>
  );
}
