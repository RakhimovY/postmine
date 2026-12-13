import { createContext } from 'react';



export type ChatNavigation = { href(path: string): string; open(path: string): void };
export const ChatNavigationContext = createContext<ChatNavigation | null>(null);
