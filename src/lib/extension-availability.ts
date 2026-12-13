/** The one switch for the optional Chrome extension step: the store URL. Unset or blank = no step, no detection. */
export function extensionInstallUrl(): string | null {
  return process.env.NEXT_PUBLIC_EXTENSION_URL?.trim() || null;
}
