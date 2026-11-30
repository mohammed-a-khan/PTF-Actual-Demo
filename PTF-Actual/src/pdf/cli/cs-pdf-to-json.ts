#!/usr/bin/env node
/**
 * cs-pdf-to-json: a PDF to the engine's JSON (DESIGN.md §5), or to plain text.
 *
 *   npx cs-pdf-to-json report.pdf -o report.json
 *   npx cs-pdf-to-json report.pdf --pages 1-3 --glyphs --words --pretty
 *   npx cs-pdf-to-json report.pdf --text
 *   npx cs-pdf-to-json secret.pdf --password '...' --top-left
 *
 * Exit codes: 0 done, 1 the PDF could not be read (the error code is printed), 2 bad arguments.
 */
import * as fs from 'fs';
import { parsePdf, openPdf } from '../api/CSPdf';
import { CSPdfError } from '../api/CSPdfErrors';
import { CSPdfOptionsInput } from '../api/CSPdfOptions';

const HELP = `Usage: cs-pdf-to-json <file.pdf> [options]
  -o, --out <file>     write to a file instead of standard output
  --pages <list>       pages to include: 3 | 1-3 | 1,4,6  (default: all)
  --text               plain text in reading order instead of JSON
  --glyphs, --words    add glyph-level / word-level output
  --no-spans --no-lines --no-rulings --no-annotations
  --top-left           coordinates from the top-left of the displayed page (y down)
  --password <pw>      tried after the empty password
  --strict             fail on any recovery instead of recovering
  --pretty             indented JSON
  -h, --help`;

function pages(v: string): number[] | { from: number; to: number } {
    const range = /^(\d+)-(\d+)$/.exec(v);
    if (range) return { from: Number(range[1]), to: Number(range[2]) };
    const list = v.split(',').map(Number);
    if (list.some((n) => !Number.isInteger(n) || n < 1)) throw new Error(`--pages: "${v}" is not a page list`);
    return list;
}

async function main(argv: string[]): Promise<number> {
    if (!argv.length || argv.includes('-h') || argv.includes('--help')) { console.log(HELP); return argv.length ? 0 : 2; }
    let file: string | undefined, out: string | undefined, text = false, pretty = false;
    const o: CSPdfOptionsInput = { include: {} };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
        switch (a) {
            case '-o': case '--out': out = val(); break;
            case '--pages': o.pages = pages(val()); break;
            case '--text': text = true; break;
            case '--glyphs': o.include!.glyphs = true; break;
            case '--words': o.include!.words = true; break;
            case '--no-spans': o.include!.spans = false; break;
            case '--no-lines': o.include!.lines = false; break;
            case '--no-rulings': o.include!.rulings = false; break;
            case '--no-annotations': o.include!.annotations = false; break;
            case '--top-left': o.coordinates = 'top-left'; break;
            case '--password': o.password = val(); break;
            case '--strict': o.strict = true; break;
            case '--pretty': pretty = true; break;
            default:
                if (a.startsWith('-')) throw new Error(`Unknown option ${a}`);
                if (file) throw new Error('One PDF at a time.');
                file = a;
        }
    }
    if (!file) throw new Error('No PDF given.');
    let output: string;
    if (text) {
        const pdf = await openPdf(file, o);
        const sel = o.pages === undefined ? undefined : Array.isArray(o.pages) ? o.pages : Array.from({ length: (o.pages as { from: number; to: number }).to - (o.pages as { from: number }).from + 1 }, (_, k) => (o.pages as { from: number }).from + k);
        output = await pdf.getText(sel ? { pages: sel.filter((n) => n <= pdf.pageCount) } : {});
        await pdf.close();
    } else {
        output = JSON.stringify(await parsePdf(file, o), null, pretty ? 2 : undefined);
    }
    if (out) fs.writeFileSync(out, output + '\n'); else process.stdout.write(output + '\n');
    return 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    if (e instanceof CSPdfError) { console.error(`${e.code}: ${e.message}`); process.exitCode = 1; return; }
    console.error((e as Error).message);
    process.exitCode = /needs a value|Unknown option|No PDF|One PDF|--pages/.test((e as Error).message) ? 2 : 1;
});
