'use client';

import { useEffect, useRef } from 'react';
import Image from 'next/image';
import { ArrowUp, ChevronDown, Plus, Square, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { DictationButton } from '@/components/dash/composer/dictation/dictation-button';
import { insertAtCaret } from '@/components/dash/composer/dictation/insert-at-caret';
import { ActionMenu } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { CHAT_MODELS, type ChatModelId } from '@/lib/chat/catalog';
import { CHAT_ATTACHMENT_MEDIA_ACCEPT } from '@/lib/chat/attachment-limits';
import { CHAT_MAX_IMAGES } from '@/lib/chat/bounds';
import type { AttachmentTile } from './chat-attachments';
import styles from './chat.module.css';

/**
 * The prompt box: the attached images, text, the model picker, dictation in the mic slot, and send (or stop while the answer
 * streams). Send waits until every image has uploaded.
 */
export function ChatInput({ value, onChange, model, onModel, sending, onSend, onStop, attachments, onAttach, onRemoveAttachment, selection }: {
  value: string;
  /** A range of the value to select and focus (a template's placeholder), with a nonce so the same range can be selected again. */
  selection?: { start: number; end: number; nonce: number } | null;
  onChange: (value: string) => void;
  model: ChatModelId;
  onModel: (model: ChatModelId) => void;
  sending: boolean;
  onSend: () => void;
  onStop: () => void;
  attachments: AttachmentTile[];
  onAttach: (files: File[]) => void;
  onRemoveAttachment: (key: string) => void;
}) {
  const t = useTranslations('chatPanel');
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const current = CHAT_MODELS.find((entry) => entry.id === model) ?? CHAT_MODELS[0];
  const uploading = attachments.some((tile) => tile.status === 'uploading');

  useEffect(() => {
    if (!selection) return;
    field.current?.focus();
    field.current?.setSelectionRange(selection.start, selection.end);
  }, [selection]);
  const canSend = !sending && !uploading && value.trim() !== '';

  function dictate(text: string) {
    const start = field.current?.selectionStart ?? value.length;
    const end = field.current?.selectionEnd ?? start;
    const prefix = start > 0 && !/\s/.test(value[start - 1]) ? ' ' : '';
    const next = insertAtCaret(value, { start, end }, prefix + text);
    onChange(next.value);
    window.requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(next.caret, next.caret); });
  }

  const modelButton = <Button type="button" size="S" variant="secondary" className={styles.model}
    aria-label={t('chooseModel', { model: current.label })}>
    <span className={styles.modelName}>{current.label}</span><ChevronDown size={14} aria-hidden="true" />
  </Button>;
  const modelItems = CHAT_MODELS.map((entry) => ({
    id: entry.id,
    label: entry.label,
    onSelect: () => onModel(entry.id),
  }));

  return <form className={styles.prompt} data-chat-input onSubmit={(event) => { event.preventDefault(); if (canSend) onSend(); }}>
    {attachments.length > 0 ? <ul className={styles.attachments} aria-label={t('attachments')}>
      {attachments.map((tile) => <li key={tile.key} className={styles.attachment} data-status={tile.status}>
        <Image src={tile.preview} alt={tile.name} width={56} height={56} unoptimized className={styles.attachmentImage} />
        <Button type="button" variant="ghost" size="XS" iconOnly className={styles.attachmentRemove}
          aria-label={t('attachmentRemove', { name: tile.name })} onClick={() => onRemoveAttachment(tile.key)}>
          <X size={12} aria-hidden="true" />
        </Button>
      </li>)}
    </ul> : null}
    <Textarea ref={field} rows={3} aria-label={t('input')} placeholder={t('input')} className={styles.text} value={value} disabled={sending}
      onChange={(event) => onChange(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }} />
    <div className={styles.tools}>
      <input ref={picker} type="file" accept={CHAT_ATTACHMENT_MEDIA_ACCEPT} multiple hidden data-chat-attach-input
        onChange={(event) => { onAttach(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
      <Button type="button" variant="tool" iconOnly aria-label={t('attach')} disabled={sending || attachments.length >= CHAT_MAX_IMAGES}
        onClick={() => picker.current?.click()}>
        <Plus size={19} aria-hidden="true" />
      </Button>
      <div className={styles.modelControl}>
        <ActionMenu side="top" align="start" trigger={modelButton} items={modelItems} />
      </div>
      <div className={styles.dictationSlot}>
        <DictationButton onText={dictate} toggles={false} disabled={sending} />
      </div>
      {sending ? (
        <Button type="button" size="S" variant="primary" iconOnly className={styles.send} aria-label={t('stop')} onClick={onStop}>
          <Square size={13} fill="currentColor" aria-hidden="true" />
        </Button>
      ) : (
        <Button type="submit" size="S" variant="primary" iconOnly className={styles.send} disabled={!canSend} aria-label={t('send')}>
          <ArrowUp size={18} aria-hidden="true" />
        </Button>
      )}
    </div>
  </form>;
}
