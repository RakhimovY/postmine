/** Content-free stable X account fingerprint for logs and persisted provenance. */
import 'server-only';

import { createHash } from 'node:crypto';

export function redactXAccountId(accountId: string): string {
  return `sha256:${createHash('sha256').update(accountId).digest('hex').slice(0, 16)}`;
}
