import { stripAnsi } from './components/Ansi';

/** The latest line of a run's output worth showing while it runs (a step, a scenario, a result), shortened. */
export function progressLine(lines: string[]): string | undefined {
    for (let i = lines.length - 1; i >= 0; i--) {
        const t = stripAnsi(lines[i]).replace(/\s+/g, ' ').trim();
        if (!t || /^[-=─━_*•.\s]+$/.test(t)) continue;
        return t.length > 140 ? `${t.slice(0, 137)}…` : t;
    }
    return undefined;
}
