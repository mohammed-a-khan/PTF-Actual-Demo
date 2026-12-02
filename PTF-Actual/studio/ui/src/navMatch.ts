/** Matching in Go to anything (no browser needed: unit-tested). */
/** Rank of a match: 0 the label starts with it, 1 the label has it, 2 only the hint has it; -1 no match (every word must match). */
export function matchRank(q: string, label: string, hint = ''): number {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return 1;
    const l = label.toLowerCase(), h = hint.toLowerCase();
    if (!words.every((w) => l.includes(w) || h.includes(w))) return -1;
    return l.startsWith(words[0]) ? 0 : words.every((w) => l.includes(w)) ? 1 : 2;
}

