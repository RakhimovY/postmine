'use client';

import { createContext } from 'react';
import type { ComposerIdentity } from './composer-part';
import type { ComposerHostNavigation } from './composer-surface';
import type { DictationCaptureStarter } from './dictation/capture';
import type { ComposerController } from './use-composer';

export const ComposerContext = createContext<{
  composer: ComposerController; identity: ComposerIdentity; setTimeZone(timeZone: string): void;
  onHostNavigate?: ComposerHostNavigation;
  onOpenContext?: () => void;
  dictation?: DictationCaptureStarter;
} | null>(null);
