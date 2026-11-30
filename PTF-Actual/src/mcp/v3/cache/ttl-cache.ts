/**
 * LRU + TTL cache primitive.
 *
 * Used by the indexing tools so repeat calls within a session don't re-walk
 * the tree. Chosen deliberately over Node's built-in Map for the LRU behavior
 * and the TTL expiry — both matter under Copilot's token-based billing (every
 * cached response is a saved input-token round trip).
 *
 * Not thread-safe (we don't need it; MCP handlers are single-writer).
 */

export interface TtlCacheEntry<V> {
    value: V;
    expiresAt: number;
}

export class TtlCache<K, V> {
    private readonly map = new Map<K, TtlCacheEntry<V>>();
    private hits = 0;
    private misses = 0;
    private evictions = 0;

    constructor(private readonly maxEntries: number, private readonly ttlMs: number) {}

    get(key: K, now: number = Date.now()): V | undefined {
        const entry = this.map.get(key);
        if (!entry) { this.misses += 1; return undefined; }
        if (entry.expiresAt <= now) {
            this.map.delete(key);
            this.misses += 1;
            return undefined;
        }
        // LRU touch — move to end.
        this.map.delete(key);
        this.map.set(key, entry);
        this.hits += 1;
        return entry.value;
    }

    set(key: K, value: V, now: number = Date.now()): void {
        // Evict oldest if at capacity and this is a new key.
        if (!this.map.has(key) && this.map.size >= this.maxEntries) {
            const oldest = this.map.keys().next().value;
            if (oldest !== undefined) {
                this.map.delete(oldest);
                this.evictions += 1;
            }
        }
        this.map.set(key, { value, expiresAt: now + this.ttlMs });
    }

    delete(key: K): boolean {
        return this.map.delete(key);
    }

    clear(): void {
        this.map.clear();
        this.hits = 0;
        this.misses = 0;
        this.evictions = 0;
    }

    stats(): { size: number; hits: number; misses: number; evictions: number; hitRate: number } {
        const total = this.hits + this.misses;
        return {
            size: this.map.size,
            hits: this.hits,
            misses: this.misses,
            evictions: this.evictions,
            hitRate: total === 0 ? 0 : this.hits / total,
        };
    }
}
