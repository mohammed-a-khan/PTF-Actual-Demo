/** "The Studio changed files in a repository": caches of what is read from the repository start over. */
const listeners = new Set<() => void>();
export function onRepoWrite(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }
export function repoWritten(): void { for (const fn of listeners) { try { fn(); } catch { /* a cache */ } } }
