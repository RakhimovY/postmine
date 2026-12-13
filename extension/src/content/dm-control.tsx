import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { MOD_LABEL, toolForHotkey } from '@/components/dash/composer/tool-hotkeys';
import { AI_ICONS } from '../../../src/components/dash/composer/ai/ai-icons';
import aiStyles from '../../../src/components/dash/composer/ai/ai.module.css';
import { DmImproveMenuContent } from '../../../src/components/dash/composer/ai/rewrite-ui';
import type { RewriteCommand } from '../../../src/components/dash/composer/ai/rewrite-overlay';
import { DictationButton, DictationSurface } from '../../../src/components/dash/composer/dictation/dictation-button';
import { Button } from '../../../src/components/ui/button';
import { Popover } from '../../../src/components/ui/popover';
import { Hint } from '../../../src/components/ui/tooltip';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { extensionDictation } from '../platform/dictation';
import { useReplyConsent } from './consent';
import { insertDictatedDm } from './dm-target';

/** One DM composer's mount: the textarea, its shadow host placed after X's input container, and the key a re-created mount changes. */
export type DmMount = { input: HTMLTextAreaElement; host: HTMLElement; shadow: ShadowRoot; key: string };



export function DmTools({ mount, popoverHost, ownerScope, improve }: {
  mount: DmMount;
  popoverHost: HTMLElement;
  ownerScope: string;
  /** The caller's Improve: the background rewrites the draft and writes the answer into the textarea. */
  improve: (command: RewriteCommand) => Promise<void>;
}) {
  const t = useTranslations('dashboard.composer.ai');
  const consent = useReplyConsent();
  const { input, shadow } = mount;
  const [draft, setDraft] = useState(input.value);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const sync = () => setDraft(input.value);
    input.addEventListener('input', sync);
    return () => input.removeEventListener('input', sync);
  }, [input]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Only the user's own keys drive the tools: a page's synthetic key never starts a capture or a rewrite.
      if (!event.isTrusted) return;
      const tool = toolForHotkey(event);
      const button = tool ? shadow.querySelector<HTMLButtonElement>(`[data-composer-tool="${tool}"]`) : null;
      if (!button) return;
      event.preventDefault(); event.stopPropagation();
      if (!button.disabled) button.click();
    };
    input.addEventListener('keydown', onKey, true);
    return () => input.removeEventListener('keydown', onKey, true);
  }, [input, shadow]);
  function requestOpen(next: boolean) {
    if (!next) { setOpen(false); return; }
    if (busy || !input.value.trim()) return;
    setChecking(true);
    // The first Improve of an account without consent opens the consent modal; the menu opens only after "I understand".
    void consent({ input, key: mount.key }, () => setOpen(true)).finally(() => setChecking(false));
  }
  function runCommand(command: RewriteCommand) {
    setOpen(false);
    setBusy(true);
    void improve(command)
      .catch(() => notify({ type: 'error', title: en.dashboard.composer.ai.failed }))
      .finally(() => setBusy(false));
  }
  const ImproveGlyph = AI_ICONS.improve;
  const BusyGlyph = AI_ICONS.busy;
  return <DictationSurface.Provider value={{ capture: extensionDictation, container: popoverHost, receivesPointer: true }}>
    <span className="pm-native-tools">
      <DictationButton onText={(text) => insertDictatedDm(input, text)} scope={ownerScope} />
      <Popover.Root open={open} onOpenChange={requestOpen}>
        <Hint label={`${t('improve')} (${MOD_LABEL}+K)`} disabled={open} container={popoverHost}>
          <Popover.Trigger render={<Button variant="tool" />} data-composer-tool="improve" aria-label={t('improve')}
            disabled={!draft.trim() || busy || checking} data-ai-busy={busy || undefined}>
            <span className="pm-native-tool-glyph">{busy ? <BusyGlyph className={aiStyles.spin} /> : <ImproveGlyph />}</span>
          </Popover.Trigger>
        </Hint>
        <Popover.Panel surface="ai-menu" role="menu" aria-label={t('improve')} container={popoverHost} receivesPointer side="top" align="start" sideOffset={7}>
          <DmImproveMenuContent busy={busy} onRun={runCommand} />
        </Popover.Panel>
      </Popover.Root>
    </span>
  </DictationSurface.Provider>;
}
