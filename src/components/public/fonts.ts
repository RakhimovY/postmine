import { Newsreader } from 'next/font/google';

/** The display serif of the public pages. Kept out of app/fonts.ts so the app does not preload it. */
export const newsreader = Newsreader({
  subsets: ['latin'],
  weight: 'variable',
  style: ['normal', 'italic'],
  axes: ['opsz'],
  variable: '--font-newsreader',
  display: 'swap',
});
