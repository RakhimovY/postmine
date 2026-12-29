import { PublicFrame } from '@/components/public/public-frame';
import { Reveal } from '@/components/public/reveal';
import { ClickSpark } from '@/components/ui/click-spark';
import { InfoHintSide } from '@/components/ui/info-hint-side';
import { Hero } from './hero';
import { Video } from './video';
import { Proof } from './proof';
import { Flow } from './flow';
import { Deck } from './deck';
import { ProductHuntBadge } from './product-hunt-badge';
import { CompetitorCompare } from './competitor-compare';
import { Pricing, Faq } from './landing-sections';
import { Closing } from './closing';
import { newsreader } from './fonts';
import s from './landing-page.module.css';

export function LandingPage() {
  return (
    <PublicFrame label="Landing" grid={false} bottom={<ProductHuntBadge />}>
      <Reveal />
      <ClickSpark />
      <div className="scroll-progress" />

      <main id="top" className={`${s.main} ${newsreader.variable}`}>
        <Hero />
        <Video />
        <Proof />
        <Flow />
        <Deck />
        <CompetitorCompare />
        <InfoHintSide value="bottom"><Pricing start="pro" /></InfoHintSide>
        <Faq />
        <Closing />
      </main>
    </PublicFrame>
  );
}
