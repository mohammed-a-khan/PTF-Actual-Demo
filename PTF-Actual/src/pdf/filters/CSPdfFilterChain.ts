/**
 * A stream's /Filter (a name or an array, applied in order) with its /DecodeParms (one per filter, or null).
 * Abbreviated names from inline images (§8.9.7) are accepted. Image filters stop the chain: the bytes so far come
 * back with the image filter named, for callers that only report images.
 */
import { CSPdfError } from '../api/CSPdfErrors';
import { CSPdfBudget } from '../api/CSPdfOptions';
import { CSPdfWarnings } from '../api/CSPdfErrors';
import { PdfDict, PdfName, PdfPrimitive } from '../syntax/CSPdfObjects';
import { applyPredictor, ascii85Decode, asciiHexDecode, FilterContext, flateDecode, lzwDecode, runLengthDecode } from './CSPdfFilters';

const ALIASES: Record<string, string> = { Fl: 'FlateDecode', LZW: 'LZWDecode', A85: 'ASCII85Decode', AHx: 'ASCIIHexDecode', RL: 'RunLengthDecode', DCT: 'DCTDecode', CCF: 'CCITTFaxDecode' };
export const IMAGE_FILTERS = new Set(['DCTDecode', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode']);

export interface Decoded { data: Buffer; /** The image filter the chain stopped at, if any. */ imageFilter?: string }

/** Resolves indirect objects inside /Filter and /DecodeParms. */
export type Resolve = (v: PdfPrimitive | undefined) => PdfPrimitive | undefined;

export function filtersOf(dict: PdfDict, resolve: Resolve = (v) => v): Array<{ name: string; parms: PdfDict | null }> {
    const f = resolve(dict.get('Filter') ?? dict.get('F'));
    const p = resolve(dict.get('DecodeParms') ?? dict.get('DP'));
    const names = f instanceof PdfName ? [f] : Array.isArray(f) ? f.map((x) => resolve(x)) : [];
    const parms = Array.isArray(p) ? p.map((x) => resolve(x)) : [p];
    return names.filter((n): n is PdfName => n instanceof PdfName).map((n, i) => {
        const pi = parms[i];
        return { name: ALIASES[n.name] ?? n.name, parms: pi instanceof PdfDict ? pi : null };
    });
}

export function decodeStream(raw: Buffer, dict: PdfDict, o: { warnings: CSPdfWarnings; budget: CSPdfBudget; objectRef?: string; resolve?: Resolve }): Decoded {
    const ctx: FilterContext = { warnings: o.warnings, maxBytes: o.budget.limits.maxStreamBytes, ...(o.objectRef ? { objectRef: o.objectRef } : {}) };
    let data = raw;
    for (const { name, parms } of filtersOf(dict, o.resolve)) {
        if (IMAGE_FILTERS.has(name)) {
            o.warnings.add('IMAGE_FILTER_NOT_DECODED', `${name} image data is not decoded`, { objectRef: o.objectRef });
            return { data, imageFilter: name };
        }
        switch (name) {
            case 'FlateDecode': data = applyPredictor(flateDecode(data, ctx), parms, ctx); break;
            case 'LZWDecode': data = applyPredictor(lzwDecode(data, parms, ctx), parms, ctx); break;
            case 'ASCII85Decode': data = ascii85Decode(data, ctx); break;
            case 'ASCIIHexDecode': data = asciiHexDecode(data, ctx); break;
            case 'RunLengthDecode': data = runLengthDecode(data, ctx); break;
            case 'Crypt':
                // /Identity (or a crypt filter the security layer already applied) leaves the data as it is.
                break;
            default:
                throw new CSPdfError('UNSUPPORTED_FILTER', `Unknown filter /${name}.`, { objectRef: o.objectRef });
        }
        o.budget.addDecoded(data.length);
    }
    return { data };
}
