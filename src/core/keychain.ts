/**
 * keychain — secret storage for provider credentials and OAuth tokens.
 *
 * The only backend shipped here is an AES-256-GCM encrypted file in the data
 * directory (`<data>/keychain.json`). Each entry is encrypted separately and bound
 * to its (service, account) pair through the GCM additional-authenticated-data, so
 * a ciphertext cannot be moved to another entry without failing authentication.
 *
 * The key comes from one of two sources:
 *  - `ARGO_KEYCHAIN_PASS`: a passphrase stretched with scrypt and the file's salt.
 *  - otherwise a random 32-byte key file (`<data>/keychain.key`, mode 0600), created
 *    on first use.
 *
 * OS keychain backends (macOS `security`, libsecret, cmdkey) are optional and are
 * not wired yet; this file backend is what tests and CI run against.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError } from './errors.ts';
import { resolvePaths } from '../lib/paths.ts';

export interface Keychain {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

/** Module-local error codes (the shared Codes table has no keychain entry). */
const KEYCHAIN_ERROR = 'keychain.error';
const KEYCHAIN_CORRUPT = 'keychain.corrupt';

const FILE_VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const SALT_BYTES = 16;
const FILE_NAME = 'keychain.json';
const KEY_FILE_NAME = 'keychain.key';

interface EncryptedEntry {
  iv: string;
  tag: string;
  data: string;
}

interface KeychainFile {
  version: number;
  salt: string;
  entries: Record<string, EncryptedEntry>;
}

function entryKey(service: string, account: string): string {
  return JSON.stringify([service, account]);
}

function deriveFromPassphrase(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, KEY_BYTES, (err, key) => {
      if (err) reject(new ArgoError(KEYCHAIN_ERROR, 'key derivation failed', err));
      else resolve(key);
    });
  });
}

function decrypt(key: Buffer, entry: EncryptedEntry, service: string, account: string): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
    decipher.setAAD(Buffer.from(entryKey(service, account)));
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]);
    return plain.toString('utf8');
  } catch (err) {
    throw new ArgoError(
      KEYCHAIN_CORRUPT,
      'cannot decrypt keychain entry (wrong ARGO_KEYCHAIN_PASS or tampered file)',
      err,
    );
  }
}

class FileKeychain implements Keychain {
  private keyPromise: Promise<Buffer> | undefined;

  constructor(
    private readonly dir: string,
    private readonly passphrase: string | undefined,
  ) {}

  async get(service: string, account: string): Promise<string | null> {
    const file = await this.read();
    const entry = file.entries[entryKey(service, account)];
    if (!entry) return null;
    const key = await this.loadKey(file.salt);
    return decrypt(key, entry, service, account);
  }

  async set(service: string, account: string, secret: string): Promise<void> {
    const file = await this.read();
    const key = await this.loadKey(file.salt);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(entryKey(service, account)));
    const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    file.entries[entryKey(service, account)] = {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    await this.write(file);
  }

  async delete(service: string, account: string): Promise<void> {
    const file = await this.read();
    const k = entryKey(service, account);
    if (!(k in file.entries)) return;
    delete file.entries[k];
    await this.write(file);
  }

  private get filePath(): string {
    return join(this.dir, FILE_NAME);
  }

  private async read(): Promise<KeychainFile> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: FILE_VERSION, salt: randomBytes(SALT_BYTES).toString('base64'), entries: {} };
      }
      throw new ArgoError(KEYCHAIN_ERROR, `cannot read keychain at ${this.filePath}`, err);
    }
    let parsed: Partial<KeychainFile>;
    try {
      parsed = JSON.parse(raw) as Partial<KeychainFile>;
    } catch (err) {
      throw new ArgoError(KEYCHAIN_CORRUPT, `keychain file is not valid JSON: ${this.filePath}`, err);
    }
    if (
      parsed.version !== FILE_VERSION ||
      typeof parsed.salt !== 'string' ||
      typeof parsed.entries !== 'object' ||
      parsed.entries === null
    ) {
      throw new ArgoError(KEYCHAIN_CORRUPT, `unsupported keychain file: ${this.filePath}`);
    }
    return parsed as KeychainFile;
  }

  private async write(file: KeychainFile): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.filePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new ArgoError(KEYCHAIN_ERROR, `cannot write keychain at ${this.filePath}`, err);
    }
  }

  private loadKey(saltB64: string): Promise<Buffer> {
    this.keyPromise ??= this.resolveKey(saltB64);
    return this.keyPromise;
  }

  private async resolveKey(saltB64: string): Promise<Buffer> {
    if (this.passphrase !== undefined) {
      return deriveFromPassphrase(this.passphrase, Buffer.from(saltB64, 'base64'));
    }
    return this.readOrCreateKeyFile();
  }

  private async readOrCreateKeyFile(): Promise<Buffer> {
    const path = join(this.dir, KEY_FILE_NAME);
    try {
      return await readFile(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new ArgoError(KEYCHAIN_ERROR, `cannot read keychain key at ${path}`, err);
      }
    }
    await mkdir(this.dir, { recursive: true });
    const key = randomBytes(KEY_BYTES);
    try {
      // `wx` fails if another process created the key first; then we use theirs.
      await writeFile(path, key, { mode: 0o600, flag: 'wx' });
      await chmod(path, 0o600);
      return key;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return readFile(path);
      throw new ArgoError(KEYCHAIN_ERROR, `cannot create keychain key at ${path}`, err);
    }
  }
}

/**
 * The keychain for this process. Reads `ARGO_KEYCHAIN_PASS` and the data
 * directory from `env` (defaults to `process.env`).
 */
export function getKeychain(env: NodeJS.ProcessEnv = process.env): Keychain {
  const dir = resolvePaths(env).data;
  const pass = env.ARGO_KEYCHAIN_PASS;
  return new FileKeychain(dir, pass !== undefined && pass !== '' ? pass : undefined);
}
