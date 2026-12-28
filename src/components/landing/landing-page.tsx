import { PublicFrame } from '@/components/public/public-frame';
import { Reveal } from '@/components/public/reveal';
import { ClickSpark } from '@/components/ui/click-spark';
import { Hero } from './hero';
import { Video } from './video';
import { Proof } from './proof';
import { Flow } from './flow';
import { Deck } from './deck';
import { ProductHuntBadge } from './product-hunt-badge';
import { CompetitorCompare } from './competitor-compare';
import { Pricing, Faq } from './landing-sections';
import { FinalCta } from './final-cta';
import { newsreader } from './fonts';
import s from './landing-page.module.css';

export function LandingPage() {
  return (
    <PublicFrame label="Landing" className={newsreader.variable} grid={false} bottom={<ProductHuntBadge />}>
      <Reveal />
      <ClickSpark />
      <div className="scroll-progress" />

      <main id="top" className={s.main}>
        <Hero />
        <Video />
        <Proof />
        <Flow />
        <Deck />
        <CompetitorCompare />
        <Pricing />
        <Faq />
        <FinalCta landing />
      </main>
    </PublicFrame>
  );
}
