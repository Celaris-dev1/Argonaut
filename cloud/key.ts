/**
 * key — a job's own key: who it belongs to and until when, sealed so that only the site can read it.
 *
 * The site opens it with the same secret and lets it use the models as that person, nothing else.
 */
export interface JobOwner {
  uid: string;
  email: string;
  job: string;
  /** Epoch ms. */
  exp: number;
}

const PREFIX = 'ajt_';

async function aes(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealKey(secret: string, owner: JobOwner): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(secret), new TextEncoder().encode(JSON.stringify(owner))));
  return PREFIX + btoa(String.fromCharCode(...iv, ...sealed)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** The owner of a key, or null when it is not ours or has expired. */
export async function openKey(secret: string, key: string): Promise<JobOwner | null> {
  if (!secret || !key.startsWith(PREFIX) || key.length > 2000) return null;
  try {
    const bytes = Uint8Array.from(atob(key.slice(PREFIX.length).replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await aes(secret), bytes.slice(12));
    const owner = JSON.parse(new TextDecoder().decode(plain)) as JobOwner;
    return owner.exp > Date.now() ? owner : null;
  } catch {
    return null;
  }
}
