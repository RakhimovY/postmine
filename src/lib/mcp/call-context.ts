import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ApiKeyScope } from './api-contract';



export interface McpKeyCall {
  token: string;
  userId: string;
  scopes: ApiKeyScope;
}

const storage = new AsyncLocalStorage<McpKeyCall>();

export function runAsMcpKey<T>(call: McpKeyCall, run: () => Promise<T>): Promise<T> {
  return storage.run(call, run);
}

export function currentMcpKeyCall(): McpKeyCall | undefined {
  return storage.getStore();
}



export interface ChatCall {
  userId: string;
  scopes: ApiKeyScope;
   
  stopped?: () => boolean;
}

const chatStorage = new AsyncLocalStorage<ChatCall>();

export function runAsChatCall<T>(call: ChatCall, run: () => Promise<T>): Promise<T> {
  return chatStorage.run(call, run);
}

export function currentChatCall(): ChatCall | undefined {
  return chatStorage.getStore();
}
