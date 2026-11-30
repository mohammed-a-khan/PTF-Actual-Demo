/**
 * Encodings (code → glyph name), typed in from the specifications:
 *  - WinAnsiEncoding, MacRomanEncoding: ISO 32000-1 Annex D.
 *  - StandardEncoding, Symbol and ZapfDingbats built-in encodings: from Adobe's Core-14 AFM files (their "C" codes),
 *    generated into data/core14-metrics.data.ts.
 *  - The 258 standard Macintosh glyph names (TrueType "post" table formats 1 and 2) and the CFF ISOAdobe standard
 *    strings (SIDs 0–228), for names inside embedded font programs.
 * MacExpertEncoding (expert-set fonts) is not included: such fonts fall back to their own program or ToUnicode.
 */
import { CORE14_METRICS } from '../data/core14-metrics.data';

export type Encoding = Array<string | undefined>;

const ASCII: string[] = (() => {
    const names = 'space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at'.split(' ');
    for (let c = 65; c <= 90; c++) names.push(String.fromCharCode(c));
    names.push(...'bracketleft backslash bracketright asciicircum underscore grave'.split(' '));
    for (let c = 97; c <= 122; c++) names.push(String.fromCharCode(c));
    names.push(...'braceleft bar braceright asciitilde'.split(' '));
    return names; // codes 32–126
})();

const LATIN1_UPPER = 'Agrave Aacute Acircumflex Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis Eth Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave iacute icircumflex idieresis eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis'.split(' ');

function table(from: number, names: Array<string | null>, base: Encoding = []): Encoding {
    const t: Encoding = base.slice();
    names.forEach((n, i) => { if (n) t[from + i] = n; });
    return t;
}

const asciiTable = table(32, ASCII);

export const WIN_ANSI: Encoding = table(128, [
    'Euro', null, 'quotesinglbase', 'florin', 'quotedblbase', 'ellipsis', 'dagger', 'daggerdbl', 'circumflex', 'perthousand', 'Scaron', 'guilsinglleft', 'OE', null, 'Zcaron', null,
    null, 'quoteleft', 'quoteright', 'quotedblleft', 'quotedblright', 'bullet', 'endash', 'emdash', 'tilde', 'trademark', 'scaron', 'guilsinglright', 'oe', null, 'zcaron', 'Ydieresis',
    'space', 'exclamdown', 'cent', 'sterling', 'currency', 'yen', 'brokenbar', 'section', 'dieresis', 'copyright', 'ordfeminine', 'guillemotleft', 'logicalnot', 'hyphen', 'registered', 'macron',
    'degree', 'plusminus', 'twosuperior', 'threesuperior', 'acute', 'mu', 'paragraph', 'periodcentered', 'cedilla', 'onesuperior', 'ordmasculine', 'guillemotright', 'onequarter', 'onehalf', 'threequarters', 'questiondown',
    ...LATIN1_UPPER,
], asciiTable);

export const MAC_ROMAN: Encoding = table(128, [
    'Adieresis', 'Aring', 'Ccedilla', 'Eacute', 'Ntilde', 'Odieresis', 'Udieresis', 'aacute', 'agrave', 'acircumflex', 'adieresis', 'atilde', 'aring', 'ccedilla', 'eacute', 'egrave',
    'ecircumflex', 'edieresis', 'iacute', 'igrave', 'icircumflex', 'idieresis', 'ntilde', 'oacute', 'ograve', 'ocircumflex', 'odieresis', 'otilde', 'uacute', 'ugrave', 'ucircumflex', 'udieresis',
    'dagger', 'degree', 'cent', 'sterling', 'section', 'bullet', 'paragraph', 'germandbls', 'registered', 'copyright', 'trademark', 'acute', 'dieresis', 'notequal', 'AE', 'Oslash',
    'infinity', 'plusminus', 'lessequal', 'greaterequal', 'yen', 'mu', 'partialdiff', 'summation', 'product', 'pi', 'integral', 'ordfeminine', 'ordmasculine', 'Omega', 'ae', 'oslash',
    'questiondown', 'exclamdown', 'logicalnot', 'radical', 'florin', 'approxequal', 'Delta', 'guillemotleft', 'guillemotright', 'ellipsis', 'space', 'Agrave', 'Atilde', 'Otilde', 'OE', 'oe',
    'endash', 'emdash', 'quotedblleft', 'quotedblright', 'quoteleft', 'quoteright', 'divide', 'lozenge', 'ydieresis', 'Ydieresis', 'fraction', 'currency', 'guilsinglleft', 'guilsinglright', 'fi', 'fl',
    'daggerdbl', 'periodcentered', 'quotesinglbase', 'quotedblbase', 'perthousand', 'Acircumflex', 'Ecircumflex', 'Aacute', 'Edieresis', 'Egrave', 'Iacute', 'Icircumflex', 'Idieresis', 'Igrave', 'Oacute', 'Ocircumflex',
    null, 'Ograve', 'Uacute', 'Ucircumflex', 'Ugrave', 'dotlessi', 'circumflex', 'tilde', 'macron', 'breve', 'dotaccent', 'ring', 'cedilla', 'hungarumlaut', 'ogonek', 'caron',
], table(32, ASCII.map((n) => (n === 'quotesingle' ? 'quotesingle' : n))));

/** A built-in encoding from the Core-14 AFM data (code → glyph name). */
function afmEncoding(font: string): Encoding {
    const t: Encoding = [];
    const e = CORE14_METRICS[font]?.encoding ?? {};
    for (const [code, name] of Object.entries(e)) t[Number(code)] = name;
    return t;
}

/** StandardEncoding is the encoding of the standard Latin Core-14 fonts' AFM files. */
export const STANDARD: Encoding = afmEncoding('Times-Roman');
export const SYMBOL: Encoding = afmEncoding('Symbol');
export const ZAPF_DINGBATS: Encoding = afmEncoding('ZapfDingbats');

export function namedEncoding(name: string | undefined): Encoding | null {
    switch (name) {
        case 'WinAnsiEncoding': return WIN_ANSI;
        case 'MacRomanEncoding': return MAC_ROMAN;
        case 'StandardEncoding': return STANDARD;
        case 'SymbolSetEncoding': return SYMBOL;
        case 'ZapfDingbatsEncoding': return ZAPF_DINGBATS;
        default: return null;
    }
}

/** The 258 standard Macintosh glyph names, in order (TrueType "post" table). */
export const MAC_GLYPH_NAMES: string[] = ('.notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at '
    + 'A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde '
    + 'Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis '
    + 'dagger degree cent sterling section bullet paragraph germandbls registered copyright trademark acute dieresis notequal AE Oslash infinity plusminus lessequal greaterequal yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega ae oslash '
    + 'questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft guillemotright ellipsis nonbreakingspace Agrave Atilde Otilde OE oe endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction currency guilsinglleft guilsinglright fi fl '
    + 'daggerdbl periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla hungarumlaut ogonek caron '
    + 'Lslash lslash Scaron scaron Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus multiply onesuperior twosuperior threesuperior onehalf onequarter threequarters franc Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat').split(' ');

/** CFF standard strings 0–228 (the ISOAdobe charset names; CFF spec Appendix A). */
export const CFF_STANDARD_STRINGS: string[] = ('.notdef space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at '
    + 'A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde '
    + 'exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft guillemotleft guilsinglleft guilsinglright fi fl endash dagger daggerdbl periodcentered paragraph bullet quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand questiondown '
    + 'grave acute circumflex tilde macron breve dotaccent dieresis ring cedilla hungarumlaut ogonek caron emdash AE ordfeminine Lslash Oslash OE ordmasculine ae dotlessi lslash oslash oe germandbls '
    + 'onesuperior logicalnot mu trademark Eth onehalf plusminus Thorn onequarter divide brokenbar degree thorn threequarters twosuperior registered minus eth multiply threesuperior copyright '
    + 'Aacute Acircumflex Adieresis Agrave Aring Atilde Ccedilla Eacute Ecircumflex Edieresis Egrave Iacute Icircumflex Idieresis Igrave Ntilde Oacute Ocircumflex Odieresis Ograve Otilde Scaron Uacute Ucircumflex Udieresis Ugrave Yacute Ydieresis Zcaron '
    + 'aacute acircumflex adieresis agrave aring atilde ccedilla eacute ecircumflex edieresis egrave iacute icircumflex idieresis igrave ntilde oacute ocircumflex odieresis ograve otilde scaron uacute ucircumflex udieresis ugrave yacute ydieresis zcaron').split(' ');
