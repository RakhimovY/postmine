'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';

 
export function ReviewButtons({ id, status }: { id: string; status: string }) {
  const router = useRouter();
  const [pending, setPending] = useState<'approved' | 'rejected' | null>(null);

  async function review(next: 'approved' | 'rejected') {
    setPending(next);
    const res = await fetch('/api/admin/library', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, status: next }),
    }).catch(() => null);
    setPending(null);
    if (!res?.ok) {
      notify({ type: 'error', title: 'Sample review failed. Try again.', id: `library-review-${id}` });
      return;
    }
    router.refresh();
  }

  return (
    <>
      {status !== 'approved' && (
        <Button loading={pending === 'approved'} disabled={pending !== null} onClick={() => review('approved')}>
          Approve
        </Button>
      )}
      {status !== 'rejected' && (
        <Button variant="ghost" loading={pending === 'rejected'} disabled={pending !== null} onClick={() => review('rejected')}>
          Reject
        </Button>
      )}
    </>
  );
}
