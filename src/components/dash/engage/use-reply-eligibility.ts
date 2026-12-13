'use client';

import { useEffect, useState } from 'react';
export type ReplyTransport = 'native' | 'intent';
type Subscriber = (transport: ReplyTransport) => void;
const pending = new Map<string, Set<Subscriber>>();
let scheduled = false;

/** One DB-only eligibility request per mounted batch (at most 100 targets per request). */
function enqueue(postId: string, subscriber: Subscriber): () => void {
  const subscribers = pending.get(postId) ?? new Set<Subscriber>();
  subscribers.add(subscriber);
  pending.set(postId, subscribers);
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const entries = [...pending.entries()];
      pending.clear();
      for (let offset = 0; offset < entries.length; offset += 100) {
        const batch = entries.slice(offset, offset + 100);
        void (async () => {
          let eligibility: Record<string, unknown> = {};
          try {
            const response = await fetch('/api/replies/eligibility', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ postIds: batch.map(([id]) => id) }) });
            if (response.ok) eligibility = (await response.json()).eligibility ?? {};
          } catch { /* Missing/failed eligibility is intent, never optimistic native. */ }
          for (const [id, listeners] of batch) for (const listener of listeners) listener(eligibility[id] === 'native' ? 'native' : 'intent');
        })();
      }
    });
  }
  return () => subscribers.delete(subscriber);
}

export function useReplyEligibility(postId: string): ReplyTransport | null {
  const [resolved, setResolved] = useState<{ id: string; transport: ReplyTransport } | null>(null);
  useEffect(() => {
    let active = true;
    const remove = enqueue(postId, (transport) => { if (active) setResolved({ id: postId, transport }); });
    return () => { active = false; remove(); };
  }, [postId]);
  return resolved?.id === postId ? resolved.transport : null;
}
