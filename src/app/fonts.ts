import { Fraunces, IBM_Plex_Mono, Oswald } from "next/font/google";
import localFont from "next/font/local";

/**
 * Product font (mock parity): the SAME Inter v4 files the approved reference mock serves
 * (`src/app/fonts/inter/*.woff2`, SIL OFL 1.1 - see `fonts/inter/OFL.txt`), one variable face
 * (100-900) per unicode subset exactly as the mock's @font-face rules. A different Inter build has
 * different advance widths, so next/font/google's copy cannot be used for 1:1 text runs. The
 * subsets are listed in --font-ui in the mock's order; each downloads only when its range is used.
 */
// next/font options must be literals. adjustFontFallback is off: each variable would otherwise insert its own
// Arial fallback ahead of the next subset; the system stack after the subsets in --font-ui is the one fallback.

export const interLatin = localFont({
  src: "./fonts/inter/inter-latin.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-latin", preload: true,
  declarations: [{ prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" }],
});
export const interLatinExt = localFont({
  src: "./fonts/inter/inter-latin-ext.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-latin-ext", preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF" }],
});
export const interCyrillic = localFont({
  src: "./fonts/inter/inter-cyrillic.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-cyrillic", preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116" }],
});
export const interCyrillicExt = localFont({
  src: "./fonts/inter/inter-cyrillic-ext.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-cyrillic-ext", preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F" }],
});
export const interGreek = localFont({
  src: "./fonts/inter/inter-greek.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-greek", preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0370-0377, U+037A-037F, U+0384-038A, U+038C, U+038E-03A1, U+03A3-03FF" }],
});
export const interGreekExt = localFont({
  src: "./fonts/inter/inter-greek-ext.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-greek-ext", preload: false,
  declarations: [{ prop: "unicode-range", value: "U+1F00-1FFF" }],
});
export const interVietnamese = localFont({
  src: "./fonts/inter/inter-vietnamese.woff2", weight: "100 900", style: "normal", display: "swap", adjustFontFallback: false, variable: "--font-inter-vietnamese", preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB" }],
});

/** One class string for the root element: every Inter subset variable. */
export const interVariables = [interLatin, interLatinExt, interCyrillic, interCyrillicExt, interGreek, interGreekExt, interVietnamese]
  .map((font) => font.variable).join(" ");

export const ibmPlexMono = IBM_Plex_Mono({
  subsets: ["latin", "cyrillic"],
  weight: ["400", "500"],
  variable: "--font-mono-src",
  display: "swap",
});

 
export const fraunces = Fraunces({ subsets: ["latin"], weight: "variable", variable: "--font-fraunces", display: "swap" });
export const oswald = Oswald({ subsets: ["latin"], weight: "variable", variable: "--font-oswald", display: "swap" });
