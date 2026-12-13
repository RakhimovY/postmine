'use client';

import { useCallback, useRef, useState } from 'react';
import { ComposerPartEditor, type ComposerIdentity } from './composer-part';
import type { DictationCaptureStarter } from './dictation/capture';
import { DisclosuresDialog } from './disclosures-dialog';
import type { ComposerController } from './use-composer';
import styles from './composer.module.css';



export function ComposerEditor({ composer, identity, foldVisible, onToggleFold, desktopLayout, phoneToolbar, onOpenContext, dictation }: {
  composer: ComposerController;
  identity: ComposerIdentity;
  foldVisible: boolean;
  onToggleFold: () => void;
  /** Sidebar: the part toolbar keeps the desktop layout at any width. */
  desktopLayout?: boolean;
  phoneToolbar?: boolean;
  onOpenContext: () => void;
  dictation?: DictationCaptureStarter;
}) {
  const textareas = useRef(new Map<string, HTMLTextAreaElement>());
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const [disclosuresFor, setDisclosuresFor] = useState<string | null>(null);
  const parts = composer.draft.parts;

  const registerTextarea = useCallback((partId: string, node: HTMLTextAreaElement | null) => {
    if (node) textareas.current.set(partId, node);
    else textareas.current.delete(partId);
  }, []);

  const focusPart = useCallback((partId: string, caret?: 'end') => {
    requestAnimationFrame(() => {
      const node = textareas.current.get(partId);
      if (!node) return;
      node.focus();
      if (caret === 'end') node.setSelectionRange(node.value.length, node.value.length);
    });
  }, []);

  const disclosurePart = parts.find((part) => part.id === disclosuresFor) ?? null;

  return (
    <>
    <div className={styles.parts} data-composer-parts={parts.length}>
      {parts.map((part, index) => (
        <ComposerPartEditor
          key={part.id}
          composer={composer}
          onOpenContext={onOpenContext}
          dictation={dictation}
          part={part}
          index={index}
          count={parts.length}
          previousPartId={index > 0 ? parts[index - 1].id : null}
          identity={identity}
          foldVisible={foldVisible}
          onToggleFold={onToggleFold}
          desktopLayout={desktopLayout}
          phoneToolbar={phoneToolbar}
          onDisclosures={setDisclosuresFor}
          registerTextarea={registerTextarea}
          focusPart={focusPart}
          drag={{
            dragging: dragId === part.id,
            dropTarget: dropId === part.id && dragId !== part.id,
            onDragStart: (event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', part.id);
              setDragId(part.id);
            },
            onDragOver: (event) => {
              if (!dragId) return;
              event.preventDefault();
              setDropId(part.id);
            },
            onDrop: (event) => {
              event.preventDefault();
              const moving = dragId ?? event.dataTransfer.getData('text/plain');
              if (moving) composer.movePart(moving, index);
              setDragId(null);
              setDropId(null);
            },
            onDragEnd: () => { setDragId(null); setDropId(null); },
          }}
        />
      ))}
      <DisclosuresDialog
        part={disclosurePart}
        onChange={(disclosures) => { if (disclosurePart) composer.updatePart(disclosurePart.id, { disclosures }); }}
        onClose={() => setDisclosuresFor(null)}
      />
    </div>
    </>
  );
}
