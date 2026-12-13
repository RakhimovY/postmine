'use client';

import { useCallback, useEffect, useRef } from 'react';
import { z } from 'zod';
import { notify } from '@/lib/toast';
import { composerConversationIdentitySchema, composerInputStateSchema, type ComposerConversationIdentity, type ComposerInputState } from '@/lib/composer/conversation-identity';

const submittedInputSchema = z.object({ requestId: z.string().uuid(), text: z.string(), selectionIds: z.array(z.string()).readonly() });
const outboxSchema = z.object({ input: composerInputStateSchema, revision: z.number().int().nonnegative(), submitted: submittedInputSchema.optional() });
export type SubmittedComposerInput = z.infer<typeof submittedInputSchema>;
const keyOf = (identity: ComposerConversationIdentity) => `composer-input:${identity.userId}:${identity.projectId}:${identity.conversationId}`;

/** The buffer the user typed before this identity existed, or in the mounted conversation. */
export type TypedComposerBuffer = { draft: string; pendingAttachments: readonly { kind: string; ref: string }[] };
const typedComposerContent = (buffer: TypedComposerBuffer) => Boolean(buffer.draft.trim()) || buffer.pendingAttachments.length > 0;

/** Per-conversation write queues outlive thread switches; browser outbox protects an interrupted save. */
export function useComposerInput(projectId: string | undefined, saveError: string) {
  const identities = useRef(new Map<string, ComposerConversationIdentity>());
  const queues = useRef(new Map<string, Promise<void>>());
  const pendingInputs = useRef(new Map<string, ComposerInputState>());
  const timers = useRef(new Map<string, number>());
  const failures = useRef(new Set<string>());
  const submitted = useRef(new Map<string, SubmittedComposerInput>());
  const conflicts = useRef(new Map<string, number>());

  const hydrate = useCallback((identity: ComposerConversationIdentity, typed?: TypedComposerBuffer): ComposerInputState => {
    identity = composerConversationIdentitySchema.parse(identity);
    

    const observed = identities.current.get(identity.conversationId);
    if (observed && observed.inputRevision > identity.inputRevision) return observed.input;
    identities.current.set(identity.conversationId, identity);
    

    const serverInput = { draft: identity.input.draft, pendingAttachments: identity.input.pendingAttachments };
    const sameSources = typed !== undefined
      && typed.pendingAttachments.length === serverInput.pendingAttachments.length
      && typed.pendingAttachments.every((item, index) => item.kind === serverInput.pendingAttachments[index].kind && item.ref === serverInput.pendingAttachments[index].ref);
    if (
      typed && typedComposerContent(typed) && typedComposerContent(serverInput)
      && !(typed.draft.trim() === serverInput.draft.trim() && sameSources)
    ) {
      conflicts.current.set(identity.conversationId, identity.inputRevision);
    }
    try {
      const stored = localStorage.getItem(keyOf(identity));
      if (stored) {
        const outbox = outboxSchema.parse(JSON.parse(stored));
        if (outbox.submitted) submitted.current.set(identity.conversationId, outbox.submitted);
        if (outbox.submitted && outbox.submitted.requestId === identity.committedRequestId) {
          const input: ComposerInputState = {
            ...outbox.input,
            draft: outbox.input.draft.trim() === outbox.submitted.text.trim() ? '' : outbox.input.draft,
            pendingAttachments: outbox.input.pendingAttachments.filter((item) => !outbox.submitted!.selectionIds.includes(item.selectionId)),
            selectedPost: identity.input.selectedPost,
            requestId: null,
          };
          submitted.current.delete(identity.conversationId);
          conflicts.current.delete(identity.conversationId);
          localStorage.setItem(keyOf(identity), JSON.stringify({ input, revision: identity.inputRevision }));
          return input;
        }
        // Keep unsaved text visible, but an older outbox may not silently overwrite newer server state.
        // Refuse automatic overwrite until an explicit Send accepts the current server revision.
        if (outbox.revision < identity.inputRevision) {
          conflicts.current.set(identity.conversationId, outbox.revision);
        }
        // Text and sources are local drafts. The selected Post revision is server-owned and
        // may have advanced through a manual save while this outbox was waiting.
        return { ...outbox.input, selectedPost: identity.input.selectedPost };
      }
    } catch { /* Server snapshot remains available if browser storage is unavailable. */ }
    return identity.input;
  }, []);

  /**
   * Accepts an identity just read from the server as this owner's current revision - the
   * explicit-send rule: newer server truth replaces what was held, and a refused save resumes.
   */
  const accept = useCallback((identity: ComposerConversationIdentity): ComposerInputState => {
    const input = hydrate(identity);
    identities.current.set(identity.conversationId, identity);
    conflicts.current.delete(identity.conversationId);
    return input;
  }, [hydrate]);

  const load = useCallback(async (conversationId: string, acceptCurrentRevision = false): Promise<ComposerInputState | null> => {
    if (!projectId) return null;
    const response = await fetch('/api/composer/conversations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, conversationId }),
    });
    if (!response.ok) throw new Error('conversation_load_failed');
    const identity = composerConversationIdentitySchema.parse(await response.json());
    if (identity.projectId !== projectId || identity.conversationId !== conversationId) throw new Error('conversation_identity_changed');
    return acceptCurrentRevision ? accept(identity) : hydrate(identity);
  }, [accept, hydrate, projectId]);

  const writePending = useCallback((conversationId: string): Promise<void> => {
    const active = queues.current.get(conversationId);
    if (active) return active;
    const input = pendingInputs.current.get(conversationId);
    const current = identities.current.get(conversationId);
    if (!input || !current || !projectId) return Promise.resolve();
    pendingInputs.current.delete(conversationId);
    const serialized = JSON.stringify(input);
    const write = (async () => {
      try {
        const response = await fetch('/api/composer/conversations', {
          method: 'PATCH', keepalive: true, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, conversationId, inputRevision: current.inputRevision, input }),
        });
        if (!response.ok) throw new Error('conversation_save_failed');
        const saved = composerConversationIdentitySchema.parse(await response.json());
        if (saved.userId !== current.userId || saved.projectId !== projectId || saved.conversationId !== conversationId) throw new Error('conversation_identity_changed');
        identities.current.set(conversationId, saved);
        failures.current.delete(conversationId);
        try {
          const pending = localStorage.getItem(keyOf(saved));
          if (pending && JSON.stringify(outboxSchema.parse(JSON.parse(pending)).input) === serialized) localStorage.removeItem(keyOf(saved));
        } catch { /* The committed server snapshot remains available. */ }
      } catch (error) {
        if (!pendingInputs.current.has(conversationId)) pendingInputs.current.set(conversationId, input);
        if (!failures.current.has(conversationId)) notify({ type: 'error', title: saveError });
        failures.current.add(conversationId);
        throw error;
      }
    })();
    queues.current.set(conversationId, write);
    void write.finally(() => {
      if (queues.current.get(conversationId) === write) queues.current.delete(conversationId);
    }).catch(() => undefined);
    return write;
  }, [projectId, saveError]);

  const flush = useCallback(async (conversationId: string) => {
    do {
      const timer = timers.current.get(conversationId);
      if (timer !== undefined) window.clearTimeout(timer);
      timers.current.delete(conversationId);
      if (conflicts.current.has(conversationId)) throw new Error('conversation_save_failed');
      await (queues.current.get(conversationId) ?? writePending(conversationId));
    } while (pendingInputs.current.has(conversationId));
    if (failures.current.has(conversationId)) throw new Error('conversation_save_failed');
  }, [writePending]);

  const save = useCallback((conversationId: string, value: ComposerInputState) => {
    if (!projectId) return;
    const identity = identities.current.get(conversationId);
    if (!identity) return;
    const input = composerInputStateSchema.parse(value);
    // The latest browser outbox is synchronous; superseded server writes are discarded.
    try { localStorage.setItem(keyOf(identity), JSON.stringify({ input, revision: conflicts.current.get(conversationId) ?? identity.inputRevision, submitted: submitted.current.get(conversationId) })); } catch {
      if (!failures.current.has(conversationId)) notify({ type: 'error', title: saveError });
      failures.current.add(conversationId);
    }
    pendingInputs.current.set(conversationId, input);
    const prior = timers.current.get(conversationId);
    if (prior !== undefined) window.clearTimeout(prior);
    if (conflicts.current.has(conversationId)) {
      timers.current.delete(conversationId);
      if (!failures.current.has(conversationId)) notify({ type: 'error', title: saveError });
      failures.current.add(conversationId);
      return;
    }
    timers.current.set(conversationId, window.setTimeout(() => {
      timers.current.delete(conversationId);
      void (async () => {
        await queues.current.get(conversationId);
        if (!timers.current.has(conversationId)) await writePending(conversationId);
      })().catch(() => undefined);
    }, 600));
  }, [projectId, saveError, writePending]);

  useEffect(() => {
    const flushPending = () => {
      for (const conversationId of pendingInputs.current.keys()) void flush(conversationId).catch(() => undefined);
    };
    window.addEventListener('pagehide', flushPending);
    return () => {
      window.removeEventListener('pagehide', flushPending);
      flushPending();
    };
  }, [flush]);
  const markSubmitted = useCallback((conversationId: string, input: SubmittedComposerInput) => {
    submitted.current.set(conversationId, input);
  }, []);
  const clearSubmitted = useCallback((conversationId: string) => {
    submitted.current.delete(conversationId);
  }, []);
  

  const acceptServerRevision = useCallback((conversationId: string) => {
    conflicts.current.delete(conversationId);
    failures.current.delete(conversationId);
  }, []);
  /** The newest identity this owner accepted, so callers compare against the same server truth. */
  const observedIdentity = useCallback((conversationId: string) => identities.current.get(conversationId) ?? null, []);

  return { hydrate, accept, load, save, flush, markSubmitted, clearSubmitted, acceptServerRevision, observedIdentity };
}
