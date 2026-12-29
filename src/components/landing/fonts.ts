import { Newsreader } from 'next/font/google';

/** The landing's display serif. Kept out of app/fonts.ts so no other route preloads it. */
export const newsreader = Newsreader({
  subsets: ['latin'],
  weight: 'variable',
  style: ['normal', 'italic'],
  axes: ['opsz'],
  variable: '--font-newsreader',
  display: 'swap',
});
