'use client';




import { useEffect } from 'react';
import NextError from 'next/error';
import { reportClientError } from '@/lib/telemetry/client-reporter';

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    reportClientError(error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <NextError statusCode={500} />
      </body>
    </html>
  );
}
