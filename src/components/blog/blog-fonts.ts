import { Caveat, Fraunces, Instrument_Serif } from 'next/font/google';

/** Blog heading face (H1, H2, H3, pull-quote): Fraunces, a variable face, so bold and italic come from one file. */
export const headingFont = Fraunces({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-blog-display',
});

/** Blog key-phrase face (inline strong): Instrument Serif italic, as before. Body stays Inter. */
export const displaySerif = Instrument_Serif({
  subsets: ['latin'],
  weight: '400',
  style: ['normal', 'italic'],
  display: 'swap',
  variable: '--font-blog-serif',
});

/** Handwritten accent for the founder notes only (<Note>), never for body text. */
export const handNote = Caveat({
  subsets: ['latin'],
  weight: ['500'],
  display: 'swap',
  variable: '--font-blog-hand',
});
