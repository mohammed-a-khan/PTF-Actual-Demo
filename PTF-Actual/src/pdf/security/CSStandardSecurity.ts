/**
 * The Standard security handler (ISO 32000-1 §7.6.3–7.6.4; ISO 32000-2 §7.6.4.3.3–4 for R6), implemented from the
 * specification:
 *  - R2–R4: RC4 40–128 bits (our own RC4: OpenSSL 3 disables it) and AESV2 (AES-128-CBC); the file key from
 *    Algorithm 2 (MD5, 50 extra rounds from R3), the user password checked by Algorithm 6 (R2: RC4 of the padding;
 *    R3/R4: MD5 of padding + ID, RC4 with 20 keys), the owner password by Algorithm 7 (it decrypts /O to the user
 *    password). Per-object keys from the file key, object and generation numbers (+ "sAlT" for AES).
 *  - R5 (Adobe extension level 3) and R6: AESV3 (AES-256-CBC with the file key itself); the hash is SHA-256 (R5) or
 *    Algorithm 2.B (R6: rounds of AES-128-CBC and SHA-256/384/512); the file key unwrapped from /UE or /OE.
 *  - V4/V5 crypt filters (/CF, /StmF, /StrF; Identity = not encrypted), EncryptMetadata.
 * The empty user password is tried first (report servers usually set only an owner password).
 */
import * as crypto from 'crypto';
import { CSPdfError } from '../api/CSPdfErrors';
import { PdfDict, PdfName, PdfString } from '../syntax/CSPdfObjects';

const PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');

/** RC4 (our own: OpenSSL 3 no longer provides it by default). */
export function rc4(key: Buffer, data: Buffer): Buffer {
    const s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; const t = s[i]; s[i] = s[j]; s[j] = t; }
    const out = Buffer.alloc(data.length);
    for (let k = 0, i = 0, j = 0; k < data.length; k++) {
        i = (i + 1) & 255; j = (j + s[i]) & 255;
        const t = s[i]; s[i] = s[j]; s[j] = t;
        out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
    }
    return out;
}

const md5 = (...parts: Buffer[]) => { const h = crypto.createHash('md5'); for (const p of parts) h.update(p); return h.digest(); };

function aesDecrypt(key: Buffer, data: Buffer): Buffer {
    if (data.length < 16) return Buffer.alloc(0);
    const iv = data.subarray(0, 16), body = data.subarray(16, 16 + Math.floor((data.length - 16) / 16) * 16);
    if (!body.length) return Buffer.alloc(0);
    const d = crypto.createDecipheriv(key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc', key, iv);
    d.setAutoPadding(false);
    const out = Buffer.concat([d.update(body), d.final()]);
    // PKCS#5 padding, removed only when it is valid (some writers omit it).
    const p = out[out.length - 1];
    if (p >= 1 && p <= 16 && out.length >= p && out.subarray(out.length - p).every((x) => x === p)) return out.subarray(0, out.length - p);
    return out;
}

function aesNoIv(key: Buffer, data: Buffer, encrypt = false): Buffer {
    const c = encrypt ? crypto.createCipheriv('aes-256-cbc', key, Buffer.alloc(16)) : crypto.createDecipheriv('aes-256-cbc', key, Buffer.alloc(16));
    c.setAutoPadding(false);
    return Buffer.concat([c.update(data), c.final()]);
}

/** Algorithm 2.B (ISO 32000-2): the R6 hash. udata is the 48-byte /U for the owner hash, empty for the user. */
export function hashR6(password: Buffer, salt: Buffer, udata: Buffer): Buffer {
    let k = crypto.createHash('sha256').update(password).update(salt).update(udata).digest();
    for (let round = 0; ; round++) {
        const k1 = Buffer.concat(Array(64).fill(Buffer.concat([password, k, udata])));
        const c = crypto.createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
        c.setAutoPadding(false);
        const e = Buffer.concat([c.update(k1), c.final()]);
        let sum = 0;
        for (let i = 0; i < 16; i++) sum += e[i];
        k = crypto.createHash(['sha256', 'sha384', 'sha512'][sum % 3]).update(e).digest();
        if (round >= 63 && e[e.length - 1] <= round - 31) break;
    }
    return k.subarray(0, 32);
}

/** A password as bytes: Latin-1 (PDFDocEncoding) up to R4, UTF-8 (SASLprep-normalised, ≤127 bytes) for R5/R6. */
function passwordBytes(pw: string, r: number): Buffer {
    if (r >= 5) return Buffer.from(pw.normalize('NFKC'), 'utf8').subarray(0, 127);
    return Buffer.from(pw, 'latin1').subarray(0, 32);
}

type Method = 'None' | 'RC4' | 'AESV2' | 'AESV3';

export interface EncryptionInfo {
    encrypted: true; handler: string; revision: number; version: number; method: string; keyBits: number;
    userPasswordRequired: boolean; openedWith: 'user' | 'owner';
    permissions: { print: boolean; modify: boolean; copy: boolean; annotate: boolean; fillForms: boolean; extract: boolean; assemble: boolean; printHighRes: boolean };
}

export class CSStandardSecurity {
    readonly info: EncryptionInfo;
    private readonly key: Buffer;
    private readonly stm: Method;
    private readonly str: Method;
    readonly encryptMetadata: boolean;
    private readonly r: number;

    constructor(enc: PdfDict, id0: Buffer, password: string | undefined, resolve: (v: unknown) => unknown) {
        const get = (k: string) => resolve(enc.get(k));
        const filter = get('Filter');
        const handler = filter instanceof PdfName ? filter.name : '?';
        if (handler !== 'Standard') throw new CSPdfError('UNSUPPORTED_SECURITY_HANDLER', `The ${handler} security handler is not supported (certificates or a plug-in); only the Standard (password) handler is.`);
        const v = Number(get('V') ?? 0), r = Number(get('R') ?? 0);
        this.r = r;
        const bytes = (k: string) => { const x = get(k); return x instanceof PdfString ? x.bytes : Buffer.alloc(0); };
        const O = bytes('O'), U = bytes('U');
        const P = Number(get('P') ?? 0) | 0;
        const em = get('EncryptMetadata');
        this.encryptMetadata = em !== false;
        let lengthBits = Number(get('Length') ?? 40);
        // Crypt filters (V4, V5).
        const cfm = (name: PdfName | undefined): Method => {
            if (!name || name.name === 'Identity') return 'None';
            const cf = get('CF');
            const f = cf instanceof PdfDict ? resolve(cf.get(name.name)) : undefined;
            const m = f instanceof PdfDict ? resolve(f.get('CFM')) : undefined;
            const len = f instanceof PdfDict ? resolve(f.get('Length')) : undefined;
            if (typeof len === 'number') lengthBits = len <= 32 ? len * 8 : len;
            const mm = m instanceof PdfName ? m.name : 'None';
            return mm === 'V2' ? 'RC4' : mm === 'AESV2' ? 'AESV2' : mm === 'AESV3' ? 'AESV3' : 'None';
        };
        if (v >= 4) {
            const sf = get('StmF'), tf = get('StrF');
            this.stm = cfm(sf instanceof PdfName ? sf : undefined);
            this.str = cfm(tf instanceof PdfName ? tf : undefined);
        } else { this.stm = 'RC4'; this.str = 'RC4'; }
        if (![2, 3, 4, 5, 6].includes(r)) throw new CSPdfError('UNSUPPORTED_SECURITY_HANDLER', `Standard security handler revision ${r} is not supported.`);
        const n = r === 2 ? 5 : Math.max(5, Math.min(16, Math.floor(lengthBits / 8)));
        let key: Buffer | null = null, opened: 'user' | 'owner' = 'user', userNeeded = false;
        const tryPasswords = password === undefined ? [''] : ['', password];
        if (r <= 4) {
            const fileKey = (pw: Buffer) => {
                let h = md5(Buffer.concat([pw, PAD]).subarray(0, 32), O.subarray(0, 32), int32le(P), id0, r >= 4 && !this.encryptMetadata ? Buffer.from([255, 255, 255, 255]) : Buffer.alloc(0));
                if (r >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, n));
                return h.subarray(0, n);
            };
            const userOk = (k: Buffer) => {
                if (r === 2) return rc4(k, PAD).equals(U.subarray(0, 32));
                let x = rc4(k, md5(PAD, id0));
                for (let i = 1; i <= 19; i++) x = rc4(Buffer.from(k.map((b) => b ^ i)), x);
                return x.subarray(0, 16).equals(U.subarray(0, 16));
            };
            for (const pw of tryPasswords) {
                const k = fileKey(passwordBytes(pw, r));
                if (userOk(k)) { key = k; userNeeded = pw !== ''; break; }
                // As the owner password: it decrypts /O to the user password.
                let ok = md5(Buffer.concat([passwordBytes(pw, r), PAD]).subarray(0, 32));
                if (r >= 3) for (let i = 0; i < 50; i++) ok = md5(ok);
                const ownerKey = ok.subarray(0, n);
                let up = O.subarray(0, 32);
                if (r === 2) up = rc4(ownerKey, up);
                else for (let i = 19; i >= 0; i--) up = rc4(Buffer.from(ownerKey.map((b) => b ^ i)), up);
                const k2 = fileKey(up);
                if (userOk(k2)) { key = k2; opened = 'owner'; userNeeded = true; break; }
            }
        } else {
            const OE = bytes('OE'), UE = bytes('UE');
            const h = (pw: Buffer, salt: Buffer, ud: Buffer) => (r === 5 ? crypto.createHash('sha256').update(pw).update(salt).update(ud).digest() : hashR6(pw, salt, ud));
            for (const pwS of tryPasswords) {
                const pw = passwordBytes(pwS, r);
                if (h(pw, U.subarray(32, 40), Buffer.alloc(0)).equals(U.subarray(0, 32))) {
                    key = aesNoIv(h(pw, U.subarray(40, 48), Buffer.alloc(0)), UE.subarray(0, 32)); userNeeded = pwS !== ''; break;
                }
                const u48 = U.subarray(0, 48);
                if (h(pw, O.subarray(32, 40), u48).equals(O.subarray(0, 32))) {
                    key = aesNoIv(h(pw, O.subarray(40, 48), u48), OE.subarray(0, 32)); opened = 'owner'; userNeeded = true; break;
                }
            }
            if (!this.stm || v < 5) { /* V5 always uses crypt filters */ }
        }
        if (!key) throw new CSPdfError('ENCRYPTED_NEEDS_PASSWORD', password === undefined ? 'The document is protected by a password: pass it as the "password" option.' : 'The password is not correct.');
        this.key = key;
        const methodName = this.stm === 'None' ? this.str : this.stm;
        this.info = {
            encrypted: true, handler: 'Standard', revision: r, version: v, method: methodName === 'RC4' ? 'RC4' : methodName, keyBits: key.length * 8,
            userPasswordRequired: userNeeded, openedWith: opened,
            permissions: { print: !!(P & 4), modify: !!(P & 8), copy: !!(P & 16), annotate: !!(P & 32), fillForms: r >= 3 ? !!(P & 256) : !!(P & 32),
                extract: r >= 3 ? !!(P & 512) : !!(P & 16), assemble: r >= 3 ? !!(P & 1024) : !!(P & 8), printHighRes: r >= 3 ? !!(P & 2048) : !!(P & 4) },
        };
    }

    private objectKey(num: number, gen: number, aes: boolean): Buffer {
        if (this.r >= 5) return this.key;
        const k = md5(this.key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]), aes ? Buffer.from('sAlT') : Buffer.alloc(0));
        return k.subarray(0, Math.min(this.key.length + 5, 16));
    }

    private run(method: Method, data: Buffer, num: number, gen: number): Buffer {
        switch (method) {
            case 'None': return data;
            case 'RC4': return rc4(this.objectKey(num, gen, false), data);
            case 'AESV2': return aesDecrypt(this.objectKey(num, gen, true), data);
            case 'AESV3': return aesDecrypt(this.key, data);
        }
    }

    decryptString(data: Buffer, num: number, gen: number): Buffer { return this.run(this.str, data, num, gen); }
    decryptStream(data: Buffer, num: number, gen: number): Buffer { return this.run(this.stm, data, num, gen); }
}

const int32le = (v: number) => { const b = Buffer.alloc(4); b.writeInt32LE(v | 0, 0); return b; };
