'use client';

import { useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, History, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { BrandMark } from '@/components/brand/logo';
import { useOptionalAiCreditUsage } from '@/components/dash/ai-credit-usage';
import { notify } from '@/lib/toast';
import { CHAT_DEFAULT_MODEL_ID, type ChatConfirmTool, type ChatModelId } from '@/lib/chat/catalog';
import { CHAT_MAX_IMAGES } from '@/lib/chat/bounds';
import { ChatConversation, useNoticeTitle } from './chat-messages';
import { useConfirmChatCard } from './chat-cards';
import { ChatHeaderSlot } from './chat-header-slot';
import { ChatHistory } from './chat-history';
import { ChatInput } from './chat-input';
import { attachmentProblem, type AttachmentTile } from './chat-attachments';
import { ChatNextSteps } from './chat-next-steps';
import { ChatTemplates, placeholderOf } from './chat-templates';
import {
  applyChunk, deleteChatThread, emptyChatMessage, listChatThreads, readChatStream, readChatThread, requestChatStop, settleSteps, startChatTurn,
  uploadChatAttachment,
  type ChatMessage, type ChatNotice, type ChatThreadSummary,
} from './chat-stream';
import styles from './chat.module.css';



export function ChatPanel() {
  const t = useTranslations('chatPanel');
  const noticeTitle = useNoticeTitle();
  const confirmCard = useConfirmChatCard();
  const credits = useOptionalAiCreditUsage();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const [threads, setThreads] = useState<ChatThreadSummary[] | null>(null);
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<{ start: number; end: number; nonce: number } | null>(null);
  const selectionCount = useRef(0);
  const [attachments, setAttachments] = useState<AttachmentTile[]>([]);
  const attachmentsRef = useRef(attachments);
  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  const [model, setModel] = useState<ChatModelId>(CHAT_DEFAULT_MODEL_ID);
  const [sending, setSending] = useState(false);
  const run = useRef<AbortController | null>(null);
  const turnRef = useRef<string | null>(null);
  /** The attempt the user stopped: its answer shows the stopped note even when its stream closes without an error. */
  const stoppedAttempt = useRef<AbortController | null>(null);
  const threadRef = useRef<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const headerSlot = useContext(ChatHeaderSlot);

  useEffect(() => () => {
    run.current?.abort();
    for (const tile of attachmentsRef.current) URL.revokeObjectURL(tile.preview);
  }, []);
  useEffect(() => {
    const element = scroll.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, view]);

  const patch = (id: string, change: (message: ChatMessage) => ChatMessage) =>
    setMessages((list) => list.map((message) => (message.id === id ? change(message) : message)));

  async function send(text: string) {
    const message = text.trim();
    if (!message || run.current) return;
    const answerId = crypto.randomUUID();
    const sent = attachments.filter((tile) => tile.status === 'ready' && tile.input);
    setMessages((list) => [...list, { ...emptyChatMessage(crypto.randomUUID(), 'user', true), text: message, images: sent.map((tile) => tile.preview) },
      emptyChatMessage(answerId, 'assistant', false)]);
    setDraft('');
    setSending(true);
    const attempt = new AbortController();
    run.current = attempt;
    // Each explicit attempt that fails raises its own toast; the inline notice stays until a retry.
    const fail = (notice: ChatNotice) => {
      patch(answerId, (current) => ({ ...current, notice }));
      notify({ type: 'error', title: noticeTitle(notice) });
    };
    try {
      const start = await startChatTurn({ threadId: threadRef.current, message, model, attachments: sent.flatMap((tile) => tile.input ? [tile.input] : []) },
        attempt.signal);
      if (!start.ok) {
        fail(start.status === 402 ? { kind: 'credits', cta: start.cta ?? 'upgrade' } : { kind: 'error', code: start.error });
        return;
      }
      // The sent images stay as the message's previews; the rest are dropped.
      for (const tile of attachments) if (!sent.includes(tile)) URL.revokeObjectURL(tile.preview);
      setAttachments([]);
      threadRef.current = start.threadId;
      setThreadId(start.threadId);
      const outcome: { failed: ChatNotice | null } = { failed: null };
      await readChatStream(start.body, (chunk) => {
        if (chunk.type === 'data-turn') turnRef.current = chunk.data.turnId;
        if (chunk.type === 'error') outcome.failed = { kind: 'error', code: 'unsaved' };
        if (chunk.type === 'data-error') outcome.failed = { kind: 'error', code: chunk.data.code };
        patch(answerId, (current) => applyChunk(current, chunk));
      });
      if (stoppedAttempt.current === attempt) patch(answerId, (current) => ({ ...current, stopped: true }));
      if (outcome.failed) notify({ type: 'error', title: noticeTitle(outcome.failed) });
    } catch {
      if (attempt.signal.aborted) patch(answerId, (current) => ({ ...current, stopped: true }));
      else fail({ kind: 'error', code: 'network' });
    } finally {
      run.current = null;
      turnRef.current = null;
      setSending(false);
      patch(answerId, (current) => ({ ...current, steps: settleSteps(current.steps) }));
      setThreads(null);
      void credits?.refresh();
    }
  }

  /** The server stores the stopped answer before the stop returns; only then the stream closes, so a new message follows it. */
  /** Picked images: each one is checked, shown at once, and uploaded; a failed one is toasted and can be removed. */
  function attach(files: File[]) {
    const room = CHAT_MAX_IMAGES - attachments.length;
    if (files.length > room) notify({ type: 'error', title: t('toast.attachmentLimit', { count: CHAT_MAX_IMAGES }) });
    const picked = files.slice(0, Math.max(0, room)).filter((file) => {
      const problem = attachmentProblem(file);
      if (problem) notify({ type: 'error', title: t(`toast.attachment_${problem}`) });
      return problem === null;
    });
    const tiles = picked.map((file): AttachmentTile => ({ key: crypto.randomUUID(), name: file.name, preview: URL.createObjectURL(file), status: 'uploading' }));
    setAttachments((list) => [...list, ...tiles]);
    picked.forEach((file, index) => {
      const key = tiles[index]!.key;
      uploadChatAttachment(file).then(
        (input) => setAttachments((list) => list.map((tile) => tile.key === key ? { ...tile, status: 'ready', input } : tile)),
        () => {
          setAttachments((list) => list.map((tile) => tile.key === key ? { ...tile, status: 'failed' } : tile));
          notify({ type: 'error', title: t('toast.attachmentFailed') });
        },
      );
    });
  }

  function removeAttachment(key: string) {
    setAttachments((list) => {
      for (const tile of list) if (tile.key === key) URL.revokeObjectURL(tile.preview);
      return list.filter((tile) => tile.key !== key);
    });
  }

  /** A template without a placeholder is sent at once; one with a placeholder goes in the input with the placeholder selected. */
  function pickTemplate(prompt: string) {
    const placeholder = placeholderOf(prompt);
    if (!placeholder) {
      void send(prompt);
      return;
    }
    selectionCount.current += 1;
    setDraft(prompt);
    setSelection({ ...placeholder, nonce: selectionCount.current });
  }

  const stop = () => {
    const attempt = run.current;
    if (!attempt) return;
    stoppedAttempt.current = attempt;
    const turnId = turnRef.current;
    if (!turnId) {
      attempt.abort();
      return;
    }
    void requestChatStop(turnId).catch(() => undefined).finally(() => attempt.abort());
  };

  function newChat() {
    if (sending) return;
    threadRef.current = null;
    setThreadId(null);
    setMessages([]);
    setDraft('');
    setView('chat');
  }

  async function openHistory() {
    setView('history');
    if (threads !== null) return;
    try {
      setThreads(await listChatThreads());
    } catch {
      setView('chat');
      notify({ type: 'error', title: t('toast.historyFailed') });
    }
  }

  async function openThread(id: string) {
    try {
      const loaded = await readChatThread(id);
      threadRef.current = id;
      setThreadId(id);
      setMessages(loaded.messages);
      setView('chat');
    } catch {
      notify({ type: 'error', title: t('toast.historyFailed') });
    }
  }

  async function removeThread(id: string) {
    try {
      await deleteChatThread(id);
      setThreads((list) => list?.filter((thread) => thread.id !== id) ?? null);
      if (threadRef.current === id) newChat();
    } catch {
      notify({ type: 'error', title: t('toast.deleteFailed') });
    }
  }

  /** A chip that runs a preview's confirm, with no model call. True when it applied. */
  async function confirmStep(step: { label: string; confirm: { tool: string; token: string } }): Promise<boolean> {
    if (!threadId) return false;
    return confirmCard({ threadId, tool: step.confirm.tool as ChatConfirmTool, token: step.confirm.token });
  }

  const tail = messages[messages.length - 1];
  // The next-step chips, a schedule preview's Schedule chip included, belong to the answer that owns them: they show once it is saved (QA review round 2).
  const followups = !sending && tail?.role === 'assistant' && tail.saved ? tail.followups : [];
  const openCredits = credits ? () => credits.openUsage() : null;

  return <section className={styles.chat} aria-label={t('chat')}>
    {headerSlot ? createPortal(<>
      <Button type="button" variant="ghost" size="S" iconOnly aria-label={view === 'history' ? t('back') : t('history')}
        onClick={() => (view === 'history' ? setView('chat') : void openHistory())}>
        {view === 'history' ? <ArrowLeft size={17} aria-hidden="true" /> : <History size={17} aria-hidden="true" />}
      </Button>
      <Button type="button" variant="ghost" size="S" iconOnly aria-label={t('newChat')} title={t('newChat')}
        disabled={messages.length === 0 || sending} onClick={newChat}>
        <Plus size={17} aria-hidden="true" />
      </Button>
    </>, headerSlot) : null}
    <div ref={scroll} className={styles.scroll}>
      {view === 'history' ? (
        <ChatHistory threads={threads} onOpen={(id) => void openThread(id)} onDelete={(id) => void removeThread(id)} />
      ) : messages.length === 0 ? (
        <div className={styles.welcome}>
          <div className={styles.greeting}><BrandMark size={36} /><h2>{t('greeting')}</h2></div>
          <ChatTemplates onPick={pickTemplate} />
        </div>
      ) : (
        <ChatConversation messages={messages} threadId={threadId} sending={sending}
          onSend={(text) => void send(text)} onOpenCredits={openCredits} />
      )}
    </div>
    {view === 'chat' ? (
      <div className={styles.dock}>
        {followups.length > 0 ? <ChatNextSteps items={followups} onPick={(text) => void send(text)} onConfirm={(step) => confirmStep(step)} /> : null}
        <ChatInput value={draft} onChange={setDraft} model={model} onModel={setModel} sending={sending}
          onSend={() => void send(draft)} onStop={stop} attachments={attachments} onAttach={attach} onRemoveAttachment={removeAttachment}
          selection={selection} />
      </div>
    ) : null}
  </section>;
}
