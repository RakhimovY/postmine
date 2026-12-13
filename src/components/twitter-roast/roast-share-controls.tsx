'use client';

import { useState } from 'react';
import { IconCopy, IconDownload, IconXLogo } from '@/components/app/icons';
import { notify } from '@/lib/toast';
import {
  ROAST_SHARE_ATTR,
  buildShareText,
  captureResultPng,
  copyShareResult,
  findResultNode,
  postOnX,
  saveImageBlob,
  shareImageFileName,
} from '@/lib/twitter-roast/share-result';
import type { CaptureOutcome } from '@/lib/twitter-roast/share-result';
import { Button } from '@/components/ui/button';
import styles from './roast-share-controls.module.css';



const TOAST_ID = 'roast-share';



function skippedImagesNote(skipped: number): string {
  if (skipped <= 0) return '';
  return skipped === 1
    ? '1 image did not load, so the picture leaves it out.'
    : `${skipped} images did not load, so the picture leaves them out.`;
}

export function RoastShareControls({
  handle,
  score,
  verdict,
}: {
  /** Bare handle of the audited account, exactly as the run resolved it. */
  handle: string;
  score: number;
  verdict: string;
}) {
  const [busy, setBusy] = useState<'copy' | 'download' | null>(null);

  // Built at click time: the link is the page the visitor is actually on, with
  // no query or hash, so nothing is promised that the product does not serve.
  const shareText = () => buildShareText({
    handle,
    score,
    verdict,
    url: `${window.location.origin}${window.location.pathname}`,
  });

  const captureNode = () => {
    const node = findResultNode();
    if (!node) throw new Error('result block missing');
    return captureResultPng(node);
  };

  const copy = async () => {
    if (busy) return;
    setBusy('copy');
    try {
       
      // is started inside the vendor write (so it begins within the click) and its
      // own report is awaited below rather than assumed to have settled.
      const pending: { captured?: Promise<CaptureOutcome> } = {};
      const outcome = await copyShareResult(() => {
        const captured = captureNode();
        pending.captured = captured;
        return captured.then((result) => result.blob);
      });
      const captured = pending.captured;
      const note = captured ? skippedImagesNote((await captured).skippedImages) : '';
      notify(outcome === 'image'
        ? {
          type: 'success',
          title: 'Image copied',
          description: ['Open Post on X and paste it into your post.', note]
            .filter((part) => part !== '')
            .join(' '),
          id: TOAST_ID,
        }
        : {
          type: 'info',
          title: 'Image copying is not available here',
          description: 'This browser cannot copy images. Use Download image for the picture.',
          id: TOAST_ID,
        });
    } catch {
      notify({
        type: 'error',
        title: 'Could not copy the result',
        description: 'Try again, or use Download image.',
        id: TOAST_ID,
      });
    } finally {
      setBusy(null);
    }
  };

  const download = async () => {
    if (busy) return;
    setBusy('download');
    try {
      const captured = await captureNode();
      saveImageBlob(captured.blob, shareImageFileName(handle));
      const note = skippedImagesNote(captured.skippedImages);
      notify(note === ''
        ? { type: 'success', title: 'Image saved', id: TOAST_ID }
        : { type: 'info', title: 'Image saved', description: note, id: TOAST_ID });
    } catch {
      notify({
        type: 'error',
        title: 'Could not build the image',
        description: 'Try again in a moment.',
        id: TOAST_ID,
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className={`${styles.shareActions} pm-appear`}
      role="group"
      aria-label="Share audit result"
      {...{ [ROAST_SHARE_ATTR]: '' }}
    >
      <Button type="button" variant="secondary" size="L" className={styles.shareButton} onClick={copy} disabled={busy !== null} aria-busy={busy === 'copy'}>
        <IconCopy size={14} />
        <span>Copy image</span>
      </Button>
      {
}
      <Button type="button" variant="secondary" size="L" className={styles.shareButton} onClick={() => postOnX(shareText())} disabled={busy !== null}>
        <IconXLogo size={13} />
        <span>Post on X</span>
      </Button>
      <Button type="button" variant="primary" size="L" className={styles.shareButtonPrimary} onClick={download} disabled={busy !== null} aria-busy={busy === 'download'}>
        <IconDownload size={14} />
        <span>Download image</span>
      </Button>
    </div>
  );
}
