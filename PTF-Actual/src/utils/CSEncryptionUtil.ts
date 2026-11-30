import * as crypto from 'crypto';
import * as fs from 'fs';

/**
 * ENCRYPTED: values in configuration and data files.
 *
 * Keys:
 *  - The team's own key (recommended): an environment variable CS_ENCRYPTION_KEY (or CS_ENCRYPTION_KEY_<NAME>, for
 *    keys per project or environment), or a file named by CS_ENCRYPTION_KEY_FILE. It comes from outside the
 *    repository (a pipeline secret variable, a variable group, the Studio's secrets, the person's machine) and is
 *    never read from the repository's .env files. Values encrypted with it carry the key's id, so decryption finds
 *    the right key by itself.
 *  - The framework's built-in key: values made before (no key id), and new values when no key is set. It ships with
 *    the package, so it only hides a value from a casual reader. CS_ENCRYPTION_LEGACY=false refuses it.
 *
 * Format: ENCRYPTED:<base64 of {"encrypted","iv","tag"[,"kid"]}> (AES-256-GCM, key from PBKDF2-SHA256).
 */
export class CSEncryptionUtil {
    private static instance: CSEncryptionUtil;
    private readonly INTERNAL_KEY = 'CS-Framework-2024-Internal-Encryption-Key-V1';
    private readonly SALT = 'CS-Framework-Salt';
    private readonly ITERATIONS = 350000;
    private readonly ALGORITHM = 'aes-256-gcm';
    /** Derived keys, so a run does not repeat PBKDF2 for every value. */
    private readonly derived = new Map<string, Buffer>();

    private constructor() {
        // Private constructor for singleton
    }

    public static getInstance(): CSEncryptionUtil {
        if (!CSEncryptionUtil.instance) {
            CSEncryptionUtil.instance = new CSEncryptionUtil();
        }
        return CSEncryptionUtil.instance;
    }

    /** The id written with a value: who has the key can match it, it does not tell the key. */
    public static keyId(key: string): string {
        return crypto.createHash('sha256').update(`cs-encryption-key:${key}`).digest('hex').slice(0, 12);
    }

    /** The team's keys available to this process: from CS_ENCRYPTION_KEY, CS_ENCRYPTION_KEY_<NAME> and CS_ENCRYPTION_KEY_FILE. */
    public static keys(env: NodeJS.ProcessEnv = process.env): Array<{ source: string; key: string; id: string }> {
        const out: Array<{ source: string; key: string; id: string }> = [];
        const add = (source: string, key: string | undefined) => {
            const k = (key ?? '').trim();
            if (!k) return;
            if (k.length < 16) throw new Error(`${source}: an encryption key must be at least 16 characters.`);
            if (!out.some((x) => x.key === k)) out.push({ source, key: k, id: CSEncryptionUtil.keyId(k) });
        };
        add('CS_ENCRYPTION_KEY', env.CS_ENCRYPTION_KEY);
        for (const name of Object.keys(env).sort()) {
            if (/^CS_ENCRYPTION_KEY_[A-Z0-9_]+$/.test(name) && name !== 'CS_ENCRYPTION_KEY_FILE') add(name, env[name]);
        }
        if (env.CS_ENCRYPTION_KEY_FILE) {
            let text: string;
            try { text = fs.readFileSync(env.CS_ENCRYPTION_KEY_FILE, 'utf8'); } catch (e) { throw new Error(`CS_ENCRYPTION_KEY_FILE: cannot read ${env.CS_ENCRYPTION_KEY_FILE} (${(e as Error).message}).`); }
            add('CS_ENCRYPTION_KEY_FILE', text);
        }
        return out;
    }

    private legacyAllowed(): boolean {
        return String(process.env.CS_ENCRYPTION_LEGACY ?? '').toLowerCase() !== 'false';
    }

    private derive(secret: string): Buffer {
        let k = this.derived.get(secret);
        if (!k) {
            k = crypto.pbkdf2Sync(secret, this.SALT, this.ITERATIONS, 32, 'sha256');
            this.derived.set(secret, k);
        }
        return k;
    }

    /**
     * Encrypt with the team's key: the one named (keyEnv: CS_ENCRYPTION_KEY or CS_ENCRYPTION_KEY_<NAME>), else
     * CS_ENCRYPTION_KEY / the key file, else the built-in key (unless CS_ENCRYPTION_LEGACY=false).
     */
    public encrypt(text: string, options: { keyEnv?: string } = {}): string {
        try {
            const keys = CSEncryptionUtil.keys();
            let chosen: { key: string; id: string } | undefined;
            if (options.keyEnv) {
                chosen = keys.find((k) => k.source === options.keyEnv);
                if (!chosen) throw new Error(`${options.keyEnv} is not set (or is empty).`);
            } else {
                chosen = keys.find((k) => k.source === 'CS_ENCRYPTION_KEY') ?? keys.find((k) => k.source === 'CS_ENCRYPTION_KEY_FILE');
            }
            if (!chosen && !this.legacyAllowed()) throw new Error('CS_ENCRYPTION_LEGACY=false and no CS_ENCRYPTION_KEY is set.');

            const iv = crypto.randomBytes(16);
            const cipher = crypto.createCipheriv(this.ALGORITHM, this.derive(chosen ? chosen.key : this.INTERNAL_KEY), iv);
            const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
            const tag = cipher.getAuthTag();
            // The same object as the HTML tool makes; "kid" names the team's key.
            const encryptionData: Record<string, string> = {
                encrypted: encrypted.toString('base64'),
                iv: iv.toString('base64'),
                tag: tag.toString('base64'),
                ...(chosen ? { kid: chosen.id } : {}),
            };
            return `ENCRYPTED:${Buffer.from(JSON.stringify(encryptionData)).toString('base64')}`;
        } catch (error: any) {
            console.error(`Encryption failed: ${error.message}`);
            return text;
        }
    }

    /** The parts of an ENCRYPTED: value, or null when it is not one. */
    private parse(value: string): { encrypted: Buffer; iv: Buffer; tag: Buffer; kid?: string } | null {
        let text = (value ?? '').trim();
        if (!text) return null;
        if (text.startsWith('ENCRYPTED:')) text = text.substring('ENCRYPTED:'.length);
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
        const decoded = Buffer.from(text, 'base64').toString('utf8');
        if (!decoded.startsWith('{') || !decoded.endsWith('}')) return null;
        let d: any;
        try { d = JSON.parse(decoded); } catch { return null; }
        if (!d || !d.encrypted || !d.iv || !d.tag) return null;
        return {
            encrypted: Buffer.from(d.encrypted, 'base64'), iv: Buffer.from(d.iv, 'base64'), tag: Buffer.from(d.tag, 'base64'),
            ...(typeof d.kid === 'string' ? { kid: d.kid } : {}),
        };
    }

    /** The id of the team's key a value was encrypted with (undefined: the built-in key; null: not a value). */
    public keyIdOf(value: string): string | undefined | null {
        const p = this.parse(value);
        return p ? p.kid : null;
    }

    private open(p: { encrypted: Buffer; iv: Buffer; tag: Buffer }, secret: string): string {
        const decipher = crypto.createDecipheriv(this.ALGORITHM, this.derive(secret), p.iv);
        decipher.setAuthTag(p.tag);
        return Buffer.concat([decipher.update(p.encrypted), decipher.final()]).toString('utf8');
    }

    /** Why a value cannot be decrypted here, or null when it can. */
    public decryptProblem(value: string): string | null {
        const p = this.parse(value);
        if (!p) return 'not an ENCRYPTED: value (or damaged)';
        let keys: ReturnType<typeof CSEncryptionUtil.keys>;
        try { keys = CSEncryptionUtil.keys(); } catch (e) { return (e as Error).message; }
        if (p.kid) {
            const k = keys.find((x) => x.id === p.kid);
            if (!k) return `encrypted with the team's key ${p.kid}, which is not available: set CS_ENCRYPTION_KEY (or CS_ENCRYPTION_KEY_<NAME>, or CS_ENCRYPTION_KEY_FILE) to that key`;
            try { this.open(p, k.key); return null; } catch { return `does not decrypt with ${k.source} (damaged?)`; }
        }
        if (!this.legacyAllowed()) return 'encrypted with the framework\'s built-in key, which CS_ENCRYPTION_LEGACY=false refuses: encrypt it again with the team\'s key';
        try { this.open(p, this.INTERNAL_KEY); return null; } catch { return 'does not decrypt (damaged, or made by another tool)'; }
    }

    public decrypt(encryptedText: string): string {
        try {
            const p = this.parse(encryptedText);
            if (!p) return '';
            if (p.kid) {
                const k = CSEncryptionUtil.keys().find((x) => x.id === p.kid);
                return k ? this.open(p, k.key) : '';
            }
            return this.legacyAllowed() ? this.open(p, this.INTERNAL_KEY) : '';
        } catch {
            // Not decryptable here: empty (decryptProblem says why).
            return '';
        }
    }

    public isEncrypted(value: string): boolean {
        return typeof value === 'string' && value.startsWith('ENCRYPTED:');
    }

    public generateSecurePassword(): string {
        const length = 12;
        const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
        let password = '';

        for (let i = 0; i < length; i++) {
            const randomIndex = crypto.randomInt(0, charset.length);
            password += charset[randomIndex];
        }

        return password;
    }

    public hashPassword(password: string): string {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
        return `${salt}:${hash}`;
    }

    public verifyPassword(password: string, hashedPassword: string): boolean {
        const [salt, hash] = hashedPassword.split(':');
        const verifyHash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
        return hash === verifyHash;
    }

    /**
     * Create an encrypted value that can be used in config files
     * Useful for generating encrypted passwords and tokens
     */
    public createEncryptedConfigValue(plainText: string): string {
        return this.encrypt(plainText);
    }

    /**
     * Batch encrypt multiple values
     */
    public encryptMultiple(values: Record<string, string>): Record<string, string> {
        const encrypted: Record<string, string> = {};
        for (const [key, value] of Object.entries(values)) {
            encrypted[key] = this.encrypt(value);
        }
        return encrypted;
    }
}
