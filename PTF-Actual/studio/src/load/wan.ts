/**
 * WAN emulation's lost packets, as TCP has them: a lost packet is sent again after the retransmission time-out
 * (200 ms, doubled at each further loss of the same packet), so a lossy network makes requests slower; only a
 * packet lost again and again ends the connection (an error). Emulated in the load engine around each exchange
 * (not in the computer's network stack).
 */
/** The minimum retransmission time-out of TCP (Linux), the first wait for a lost packet. */
export const RTO_MS = 200;
/** Bytes of payload in one TCP packet on an Ethernet path. */
export const MSS = 1460;
/** A packet lost this many times in a row: the connection is given up. */
export const MAX_RESENDS = 6;

/** The packets needed for so many bytes (at least one: a request or an answer is always a packet). */
export const packetsFor = (bytes: number) => Math.max(1, Math.ceil(Math.max(0, bytes) / MSS));

/** For these bytes at this loss: the time the resends add, and whether a packet was lost too often (the connection fails). */
export function lossDelay(bytes: number, lossPercent: number, rand: () => number = Math.random): { delayMs: number; failed: boolean } {
    if (!lossPercent || lossPercent <= 0) return { delayMs: 0, failed: false };
    let delayMs = 0;
    const n = packetsFor(bytes);
    for (let i = 0; i < n; i++) {
        let rto = RTO_MS, tries = 0;
        while (rand() * 100 < lossPercent) {
            delayMs += rto; rto *= 2;
            if (++tries >= MAX_RESENDS) return { delayMs, failed: true };
        }
    }
    return { delayMs, failed: false };
}
