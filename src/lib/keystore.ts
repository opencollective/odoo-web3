/**
 * In-memory keystore for the server's signing private key.
 *
 * The private key is stored encrypted at rest (in the PRIVATE_KEY_ENCRYPTED env var).
 * The admin submits the passphrase once (via /api/unlock or onboarding).
 * The passphrase is kept in memory — the private key is decrypted on demand
 * for each signing operation and immediately discarded.
 * The passphrase is wiped on process restart, on explicit lock, and
 * automatically KEY_AUTO_LOCK_MINUTES (default 15) after the last unlock.
 *
 * Encryption: AES-256-GCM with a key derived from a passphrase via PBKDF2 (100k iterations).
 * Format: base64(salt):base64(iv):base64(ciphertext):base64(authTag)
 */

import { privateKeyToAccount } from "viem/accounts";

const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

// Only the passphrase lives in memory — the private key is decrypted on demand
let storedPassphrase: string | null = null;
let unlockedAt = 0;

/** Minutes the key stays unlocked after the passphrase was entered. 0 = no auto-lock. */
function autoLockMs(): number {
  const raw = process.env.KEY_AUTO_LOCK_MINUTES;
  const minutes = raw == null || raw.trim() === "" ? 15 : Number(raw);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}

/** Wipe the passphrase if the auto-lock delay has elapsed. */
function expireIfDue(): void {
  const ttl = autoLockMs();
  if (storedPassphrase !== null && ttl > 0 && Date.now() - unlockedAt >= ttl) {
    storedPassphrase = null;
    console.log("[keystore] Auto-locked after inactivity window");
  }
}

/** When the key will lock itself again (epoch ms), or null if locked / no auto-lock. */
export function getAutoLockAt(): number | null {
  expireIfDue();
  const ttl = autoLockMs();
  return storedPassphrase !== null && ttl > 0 ? unlockedAt + ttl : null;
}

// --- Passphrase attempt limiting -------------------------------------------
// PBKDF2 slows guessing down but does not stop it. After a few consecutive
// wrong passphrases, further attempts are refused for a growing delay.
const FREE_ATTEMPTS = 5;
const BASE_LOCKOUT_MS = 60_000;
const MAX_LOCKOUT_MS = 15 * 60_000;
let failedAttempts = 0;
let lockedOutUntil = 0;

export class TooManyAttemptsError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(
      `Too many wrong passphrases. Try again in ${retryAfterSeconds} seconds.`
    );
    this.name = "TooManyAttemptsError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function assertAttemptAllowed(): void {
  const remaining = lockedOutUntil - Date.now();
  if (remaining > 0) {
    throw new TooManyAttemptsError(Math.ceil(remaining / 1000));
  }
}

function recordAttempt(success: boolean): void {
  if (success) {
    failedAttempts = 0;
    lockedOutUntil = 0;
    return;
  }
  failedAttempts++;
  if (failedAttempts >= FREE_ATTEMPTS) {
    const delay = Math.min(
      BASE_LOCKOUT_MS * 2 ** (failedAttempts - FREE_ATTEMPTS),
      MAX_LOCKOUT_MS
    );
    lockedOutUntil = Date.now() + delay;
    console.warn(
      `[keystore] ${failedAttempts} consecutive wrong passphrases — attempts blocked for ${delay / 1000}s`
    );
  }
}

// The signer's *public* address is not a secret, so we cache it once derived.
// This lets us display "who signs" even while the keystore is locked (e.g. after
// a restart, before the passphrase has been re-entered).
let cachedSignerAddress: string | null = null;

/**
 * Return the public address of the server's signing key.
 *
 * Resolution order:
 *  1. A previously derived/cached address (survives a later lock within the process).
 *  2. The `SIGNER_ADDRESS` env var (public, safe to expose even while locked).
 *  3. Derived from the decrypted private key when the keystore is unlocked.
 *
 * Returns null only when the address is genuinely unknown (locked, never unlocked,
 * and no SIGNER_ADDRESS configured).
 */
export async function getSignerAddress(): Promise<string | null> {
  if (cachedSignerAddress) return cachedSignerAddress;

  if (process.env.SIGNER_ADDRESS) {
    cachedSignerAddress = process.env.SIGNER_ADDRESS;
    return cachedSignerAddress;
  }

  const privateKey = await getPrivateKey();
  if (!privateKey) return null;

  const formatted = privateKey.startsWith("0x")
    ? privateKey
    : `0x${privateKey}`;
  cachedSignerAddress = privateKeyToAccount(
    formatted as `0x${string}`
  ).address;
  return cachedSignerAddress;
}

/**
 * Decrypt and return the private key on demand.
 * The key exists only for the duration of the caller's use — it is not cached.
 * Returns null if locked (no passphrase stored).
 */
export async function getPrivateKey(): Promise<string | null> {
  expireIfDue();
  if (!storedPassphrase) {
    console.log("[keystore] getPrivateKey: no passphrase stored");
    return null;
  }
  const encrypted = process.env.PRIVATE_KEY_ENCRYPTED;
  if (!encrypted) {
    console.log("[keystore] getPrivateKey: no PRIVATE_KEY_ENCRYPTED env var");
    return null;
  }
  try {
    return await decrypt(encrypted, storedPassphrase);
  } catch (err) {
    console.error("[keystore] getPrivateKey: decrypt failed:", err);
    return null;
  }
}

/** Whether the keystore has a passphrase and can decrypt on demand. */
export function isUnlocked(): boolean {
  expireIfDue();
  return storedPassphrase !== null;
}

/** Whether an encrypted key is configured (and thus unlock is required). */
export function needsUnlock(): boolean {
  expireIfDue();
  return !!process.env.PRIVATE_KEY_ENCRYPTED && storedPassphrase === null;
}

/** Lock the keystore (wipe the passphrase from memory). */
export function lock(): void {
  storedPassphrase = null;
}

/**
 * Check a passphrase against PRIVATE_KEY_ENCRYPTED without changing the lock
 * state. Used to re-confirm large payments.
 * Throws TooManyAttemptsError while attempts are blocked.
 */
export async function verifyPassphrase(passphrase: string): Promise<boolean> {
  const encrypted = process.env.PRIVATE_KEY_ENCRYPTED;
  if (!encrypted) {
    throw new Error("No PRIVATE_KEY_ENCRYPTED env var configured");
  }
  assertAttemptAllowed();

  let valid = false;
  try {
    const decrypted = await decrypt(encrypted, passphrase);
    // Validate: should look like a hex private key (with or without 0x)
    const cleaned = decrypted.startsWith("0x") ? decrypted.slice(2) : decrypted;
    valid = /^[a-fA-F0-9]{64}$/.test(cleaned);
  } catch {
    valid = false;
  }
  recordAttempt(valid);
  return valid;
}

/**
 * Verify the passphrase can decrypt PRIVATE_KEY_ENCRYPTED, then store it in memory.
 * Returns true on success. Throws TooManyAttemptsError while attempts are blocked.
 */
export async function unlock(passphrase: string): Promise<boolean> {
  if (!(await verifyPassphrase(passphrase))) return false;
  storedPassphrase = passphrase;
  unlockedAt = Date.now();
  console.log("[keystore] Unlocked");
  return true;
}

// --- Crypto helpers (AES-256-GCM + PBKDF2) ---

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function toBase64(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64");
}

function fromBase64(str: string): Uint8Array {
  return new Uint8Array(Buffer.from(str, "base64"));
}

/** Encrypt a plaintext string. Returns the packed format: salt:iv:ciphertext:tag */
export async function encrypt(plaintext: string, passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt);

  const encoder = new TextEncoder();
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext)
  );

  // AES-GCM appends the 16-byte auth tag to the ciphertext
  const encryptedBytes = new Uint8Array(encrypted);
  const ciphertext = encryptedBytes.slice(0, -16);
  const authTag = encryptedBytes.slice(-16);

  return [toBase64(salt), toBase64(iv), toBase64(ciphertext), toBase64(authTag)].join(":");
}

/** Decrypt a packed string (salt:iv:ciphertext:tag) with the passphrase. */
async function decrypt(packed: string, passphrase: string): Promise<string> {
  const parts = packed.split(":");
  if (parts.length !== 4) throw new Error("Invalid encrypted format");

  const [saltB64, ivB64, ciphertextB64, tagB64] = parts;
  const salt = fromBase64(saltB64);
  const iv = fromBase64(ivB64);
  const ciphertext = fromBase64(ciphertextB64);
  const authTag = fromBase64(tagB64);

  const key = await deriveKey(passphrase, salt);

  // AES-GCM expects ciphertext + tag concatenated
  const combined = new Uint8Array(ciphertext.length + authTag.length);
  combined.set(ciphertext);
  combined.set(authTag, ciphertext.length);

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    combined
  );

  return new TextDecoder().decode(decrypted);
}
