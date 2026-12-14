import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { NextIntlClientProvider, hasLocale } from "next-intl";
import { ToastHost } from "@/components/ui/toaster";
import { getMessages, setRequestLocale } from "next-intl/server";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { PostHogProvider } from "@/components/posthog-provider";
import { Ga4Provider } from "@/components/ga4-provider";
import { ClientErrorReporter } from "@/components/client-error-reporter";
import { ConsentSlot } from "@/components/consent-slot";
import { routing } from "@/i18n/routing";
import { fraunces, ibmPlexMono, interVariables, oswald } from "@/app/fonts";
import { BASE } from "@/lib/seo-alternates";
import { PRODUCT_DESCRIPTION, TITLE_TEMPLATE } from "@/lib/seo-schema";
import "@/app/globals.css";

export const metadata: Metadata = {
  // Resolves relative OG/Twitter image URLs (e.g. opengraph-image) against the
  // canonical origin instead of localhost (silences the build metadataBase warning).
  metadataBase: new URL(BASE),
   
  title: { default: "PostMine", template: TITLE_TEMPLATE },
  // Static OG card = a real dashboard screenshot (founder call 2026-07-05): the old
  // generated card still carried the pre-pivot green "Write once" brand.
  openGraph: { locale: "en_US", images: ["/og-postmine.jpg"] },
  twitter: { card: "summary_large_image", images: ["/og-postmine.jpg"] },
  description: PRODUCT_DESCRIPTION,
};

// Mobile browser chrome color, matching the manifest theme_color.
export const viewport: Viewport = {
  themeColor: "#050608",
};

export function generateStaticParams() {
  return [{ locale: "en" }];
}

type Props = {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
};

export default async function LocaleLayout({ children, params }: Props) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  setRequestLocale(locale);

  const messages = await getMessages();

  return (
    <html
      lang="en"
      className={`${interVariables} ${ibmPlexMono.variable} ${fraunces.variable} ${oswald.variable}`}
      suppressHydrationWarning
    >
      <body>
        <NextIntlClientProvider messages={messages}>
          {children}
          {
}
          <ConsentSlot />
          <ToastHost />
          { }
          <ClientErrorReporter />
        </NextIntlClientProvider>
        {
}
        <Analytics />
        <SpeedInsights />
        <PostHogProvider />
        <Ga4Provider />
      </body>
    </html>
  );
}
