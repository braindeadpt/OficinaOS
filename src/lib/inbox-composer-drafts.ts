export const INBOX_COMPOSER_DRAFTS_KEY = "oficinaos.inbox-drafts.v1";

export function inboxComposerDraftKey(
  userId: string,
  conversationId: string
): string {
  return `${INBOX_COMPOSER_DRAFTS_KEY}:u:${userId}:${conversationId}`;
}

export function clearInboxComposerDraftsForUser(userId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  const prefix = `${INBOX_COMPOSER_DRAFTS_KEY}:u:${userId}:`;
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(prefix)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Sem storage não há rascunhos locais para limpar.
  }
}

/** Rascunhos das versões sem dono (`v1` e `v1:<conversa>`) nunca podem ser
 * lidos por outro utilizador do mesmo browser. */
export function clearLegacyInboxComposerDrafts(): void {
  if (typeof window === "undefined") {
    return;
  }
  const prefix = `${INBOX_COMPOSER_DRAFTS_KEY}:`;
  const userPrefix = `${INBOX_COMPOSER_DRAFTS_KEY}:u:`;
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const key = window.localStorage.key(i);
      if (
        key === INBOX_COMPOSER_DRAFTS_KEY ||
        (key?.startsWith(prefix) && !key.startsWith(userPrefix))
      ) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Sem storage não há rascunhos locais para limpar.
  }
}
