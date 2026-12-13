import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { MOD_LABEL } from '@/components/dash/composer/tool-hotkeys';
import { useTranslations } from 'next-intl';
import { AI_ICONS } from '../../../src/components/dash/composer/ai/ai-icons';
import aiStyles from '../../../src/components/dash/composer/ai/ai.module.css';
import { ImproveMenuContent, RewritePopover } from '../../../src/components/dash/composer/ai/rewrite-ui';
import type { RewriteCommand } from '../../../src/components/dash/composer/ai/rewrite-overlay';
import type { PartRewrite } from '../../../src/components/dash/composer/ai/use-part-rewrite';
import { DictationButton, DictationSurface } from '../../../src/components/dash/composer/dictation/dictation-button';
import { ReplyGeneratePanel, type ReplyTone } from '../../../src/components/dash/feeds/reply-generate-panel';
import { Button } from '../../../src/components/ui/button';
import { MOBILE_QUERY } from '../../../src/components/ui/mobile-query';
import { Hint } from '../../../src/components/ui/tooltip';
import { Popover } from '../../../src/components/ui/popover';
import { codepointLength } from '../../../src/lib/text/codepoint-length';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { replyToneSchema } from '../protocol';
import { extensionDictation } from '../platform/dictation';

const toneKey = 'postmine.extension.replyTone';
 
const IMPROVE_LIMIT = 25000;

function storedTone(value: unknown): ReplyTone {
  const parsed = replyToneSchema.safeParse(value);
  return parsed.success ? parsed.data : 'engaging';
}

type AiKind = 'generate' | 'improve';



export function ReplyControl({ rewrite, generate, allowGenerate, improve, dictate, draftText, busy, popoverHost, diffRef, consent, openContext }: {
  rewrite: PartRewrite;
  /** The caller's Generate: pre-checks, then the engine's flight. */
  generate: (tone: ReplyTone, thoughts: string, pitch: boolean) => Promise<void>;
   
  allowGenerate: boolean;
  /** The caller's Improve: pre-checks, then the engine's flight over the command. */
  improve: (command: RewriteCommand) => Promise<void>;
  /** The caller's dictation: the final text lands at the caret; `scope` is the signed-in account's id (its toggles). */
  dictate: { onText: (text: string) => void; scope: string };
  draftText: string;
  busy: boolean;
  popoverHost: HTMLElement;
  /** The diff's element in the reply editor: the popover anchors under it, as the dashboard reply block does. */
  diffRef: RefObject<HTMLElement | null>;
   
  consent: (run: () => void) => Promise<void>;
  /** Opens PostMine Context at Your products in a new tab: the Pitch option with no product. */
  openContext: () => void;
}) {
  const t = useTranslations('dashboard.feeds.reply');
  const [generateOpen, setGenerateOpen] = useState(false);
  const [improveOpen, setImproveOpen] = useState(false);
  const [improveSide, setImproveSide] = useState<'top' | 'bottom'>('top');
  const [tone, setTone] = useState<ReplyTone>('engaging');
  const [pitch, setPitch] = useState(false);
  const [thoughts, setThoughts] = useState('');
  const [kind, setKind] = useState<AiKind | null>(null);
  const [checking, setChecking] = useState<AiKind | null>(null);
  const toneRevision = useRef(0);
  const toolbar = useRef<HTMLSpanElement>(null);
  // The tool row as an element, for the mobile Improve menu's anchor (read after mount, never during render).
  const [toolbarEl, setToolbarEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setToolbarEl(toolbar.current), []);
  const overlay = rewrite.overlay;
  const overlayOpen = overlay !== null;
  const tooLong = codepointLength(draftText) > IMPROVE_LIMIT;
  const running = busy || rewrite.running;
  // The rendered buttons: Generate (reply boxes only), Dictate, Improve. The removal observer counts them.
  const toolCount = allowGenerate ? 3 : 2;
  useEffect(() => {
    let disposed = false;
    const revision = toneRevision.current;
    const changed = (changes: Record<string, ExtensionStorageChange>, area: string) => {
      if (area !== 'sync' || !(toneKey in changes)) return;
      toneRevision.current += 1;
      setTone(storedTone(changes[toneKey]!.newValue));
    };
    chrome.storage.onChanged.addListener(changed);
    void chrome.storage.sync.get(toneKey).then((values) => {
      if (!disposed && toneRevision.current === revision) setTone(storedTone(values[toneKey]));
    }).catch(() => {
      if (!disposed) notify({ type: 'error', title: en.connections.errGeneric, id: 'extension-reply-tone' });
    });
    return () => { disposed = true; chrome.storage.onChanged.removeListener(changed); };
  }, []);
  function selectTone(value: ReplyTone) {
    toneRevision.current += 1;
    setTone(value);
    void chrome.storage.sync.set({ [toneKey]: value }).catch(() => {
      notify({ type: 'error', title: en.connections.errGeneric });
    });
  }
  useEffect(() => {
    if (!generateOpen && !improveOpen) return;
    // X's page is outside the reply shadow: a click or key elsewhere closes the menus. Hosts are matched through composedPath,
    // since closed-shadow targets are retargeted to their host at document level.
    const anchorRoot = toolbar.current?.getRootNode();
    const anchorHost = anchorRoot instanceof ShadowRoot ? anchorRoot.host : toolbar.current;
    // The popups live in their own closed shadow layer: match its host, since the layer's children are hidden from document listeners.
    const popoverRoot = popoverHost.getRootNode();
    const popupHost = popoverRoot instanceof ShadowRoot ? popoverRoot.host : popoverHost;
    const close = () => { setGenerateOpen(false); setImproveOpen(false); };
    const outside = (event: Event) => {
      const path = event.composedPath();
      if (!path.includes(popupHost) && !path.includes(anchorHost!)) close();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const blur = () => close();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('blur', blur);
    // Either tool leaving the row (the reply box re-rendered or collapsed) closes the menus: their triggers sit inside a closed shadow.
    const removal = new MutationObserver(() => { if (!toolbar.current?.isConnected || toolbar.current.querySelectorAll('button').length < toolCount) close(); });
    removal.observe(document.documentElement, { childList: true, subtree: true });
    if (anchorRoot instanceof ShadowRoot) removal.observe(anchorRoot, { childList: true, subtree: true });
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('click', outside, true);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', blur);
      removal.disconnect();
    };
  }, [generateOpen, improveOpen, popoverHost, toolCount]);
  const GenerateGlyph = AI_ICONS.generate;
  const ImproveGlyph = AI_ICONS.improve;
  const BusyGlyph = AI_ICONS.busy;
  const busyGenerate = (running && kind === 'generate') || checking === 'generate';
  const busyImprove = (running && kind === 'improve') || checking === 'improve';
  // The pressed tool shows the shared busy state until its account check settles; both tools stay disabled meanwhile.
  function gated(pressed: AiKind, run: () => void) {
    setChecking(pressed);
    void consent(run).finally(() => setChecking(null));
  }
  return <DictationSurface.Provider value={{ capture: extensionDictation, container: popoverHost, receivesPointer: true }}><span ref={toolbar} className="pm-native-tools">
    <DictationButton onText={dictate.onText} scope={dictate.scope} />
    {allowGenerate ? <Popover.Root open={generateOpen} onOpenChange={(next) => {
      if (!next) { setGenerateOpen(false); return; }
      // The first Generate of an account without consent opens the consent modal; the popover opens only after "I understand".
      gated('generate', () => setGenerateOpen(true));
    }}>
      <Hint label={`${t('generateReply')} (${MOD_LABEL}+J)`} disabled={generateOpen} container={popoverHost}>
        <Popover.Trigger render={<Button variant="tool" />} data-composer-tool="generate" aria-label={t('generateReply')} disabled={running || overlayOpen || checking !== null} data-ai-busy={busyGenerate || undefined}>
          {busyGenerate ? <BusyGlyph className={aiStyles.spin} /> : <GenerateGlyph />}
        </Popover.Trigger>
      </Hint>
      <Popover.Panel surface="ai-generate" container={popoverHost} receivesPointer side="bottom" align="start" sideOffset={7}
        aria-label={t('generateReply')}>
        <ReplyGeneratePanel thoughts={thoughts} onThoughtsChange={setThoughts} tone={tone} onToneChange={selectTone} busy={running}
          pitch={pitch} onPitchChange={setPitch} onOpenContext={() => { setGenerateOpen(false); openContext(); }}
          onGenerate={(event) => {
            // Only a real click generates: a synthetic click from the page never starts a request.
            if (!event.nativeEvent.isTrusted || running) return;
            setGenerateOpen(false);
            setKind('generate');
            void generate(tone, thoughts, pitch);
          }} />
      </Popover.Panel>
      </Popover.Root> : null}
    <Popover.Root open={improveOpen} onOpenChange={(next) => {
      if (!next) { setImproveOpen(false); return; }
      if (running || overlayOpen || !draftText.trim() || tooLong) return;
      // The first Improve of an account without consent opens the consent modal; the menu opens only after "I understand".
      gated('improve', () => {
        setImproveSide(window.matchMedia(MOBILE_QUERY).matches ? 'bottom' : 'top');
        setImproveOpen(true);
      });
    }}>
      <Hint label={tooLong ? t('improveLimit', { limit: IMPROVE_LIMIT }) : `${t('improve')} (${MOD_LABEL}+K)`} disabled={improveOpen} container={popoverHost}>
        <Popover.Trigger render={<Button variant="tool" />} data-composer-tool="improve" aria-label={t('improve')} disabled={!draftText.trim() || tooLong || running || overlayOpen || checking !== null} data-ai-busy={busyImprove || undefined}>
          <span className="pm-native-tool-glyph">{busyImprove ? <BusyGlyph className={aiStyles.spin} /> : <ImproveGlyph />}</span>
        </Popover.Trigger>
      </Hint>
      <Popover.Panel surface="ai-menu" role="menu" aria-label={t('improve')} container={popoverHost} receivesPointer
        anchor={improveSide === 'bottom' ? toolbarEl : undefined} side={improveSide} align="start" sideOffset={7}>
        <ImproveMenuContent busy={running} onOpenContext={() => { setImproveOpen(false); openContext(); }} onRun={(command) => {
          setImproveOpen(false);
          setKind('improve');
          void improve(command);
        }} />
      </Popover.Panel>
    </Popover.Root>
    <RewritePopover rewrite={rewrite} toolbar={toolbar} caret={() => null} container={popoverHost} receivesPointer diffRef={diffRef} locked={busy} />
  </span></DictationSurface.Provider>;
}
