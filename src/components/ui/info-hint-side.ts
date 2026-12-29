'use client';

import { createContext } from 'react';

export type HintSide = 'top' | 'right' | 'bottom' | 'left';
/**
 * The side an info hint opens on when it names none. The landing opens a plan's hints below the icon, clear of the plan's button.
 * It has a file of its own, without styles: a page that sets it must not change the order of any stylesheet.
 */
export const InfoHintSide = createContext<HintSide>('top');
