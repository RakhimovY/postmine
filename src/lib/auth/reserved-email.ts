/** True only for historical PostMine non-deliverable GitHub Auth compatibility addresses. */
export function isReservedAuthEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && /@users\.invalid$/i.test(email.trim());
}
