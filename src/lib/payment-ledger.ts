/**
 * Append-only audit log of every payment attempt.
 *
 * One JSON object per line in `$DATA_DIR/payments.jsonl` (default `data/`), and
 * the same line on stdout prefixed with `[payment-audit]`. The log answers "who
 * paid what, to which IBAN, from which IP" and is also what the daily spending
 * cap and the double-payment check are computed from — so DATA_DIR must be on a
 * persistent volume, otherwise both reset on every restart.
 */
import { appendFile, mkdir } from "node:fs/promises";
import type { PlacedPayment } from "./payment-policy.ts";

export interface PaymentAuditEntry {
  ts: string;
  event:
    | "order_attempt"
    | "order_placed"
    | "order_failed"
    | "signature_proposed"
    | "refused";
  /** e.g. "invoice:123" */
  key?: string;
  label?: string;
  amount?: number;
  iban?: string;
  recipient?: string;
  accountAddress?: string;
  /** User name reported by the proxy for this request, or "unknown". */
  actor?: string;
  actorUid?: number;
  ip?: string;
  forwardedFor?: string;
  userAgent?: string;
  orderId?: string;
  signedBy?: "server-key" | "provided-signature";
  code?: string;
  error?: string;
}

const dataDir = () => process.env.DATA_DIR || "data";
const ledgerPath = () => `${dataDir()}/payments.jsonl`;

let placedCache: { path: string; placed: PlacedPayment[] } | null = null;

async function loadPlaced(): Promise<PlacedPayment[]> {
  const path = ledgerPath();
  if (placedCache && placedCache.path === path) return placedCache.placed;

  const placed: PlacedPayment[] = [];
  const file = Bun.file(path);
  if (await file.exists()) {
    for (const line of (await file.text()).split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as PaymentAuditEntry;
        if (
          entry.event === "order_placed" &&
          entry.key &&
          typeof entry.amount === "number"
        ) {
          placed.push({
            ts: entry.ts,
            key: entry.key,
            amount: entry.amount,
            orderId: entry.orderId,
          });
        }
      } catch {
        // A corrupt line must not hide the rest of the history.
        console.error("[payment-audit] Skipping unreadable ledger line");
      }
    }
  }
  placedCache = { path, placed };
  return placed;
}

/** Orders placed so far (oldest first). */
export async function getPlacedPayments(): Promise<PlacedPayment[]> {
  return [...(await loadPlaced())];
}

/**
 * Record an entry. Throws if it cannot be written to disk: callers record the
 * attempt *before* moving money, so an unwritable log blocks the payment.
 */
export async function recordPayment(
  entry: Omit<PaymentAuditEntry, "ts">
): Promise<void> {
  const full: PaymentAuditEntry = { ts: new Date().toISOString(), ...entry };
  const line = JSON.stringify(full);
  console.log(`[payment-audit] ${line}`);

  const placed = await loadPlaced();
  if (
    full.event === "order_placed" &&
    full.key &&
    typeof full.amount === "number"
  ) {
    // Count it even if the disk write below fails: the money has moved.
    placed.push({
      ts: full.ts,
      key: full.key,
      amount: full.amount,
      orderId: full.orderId,
    });
  }

  await mkdir(dataDir(), { recursive: true });
  await appendFile(ledgerPath(), line + "\n");
}

/** Best-effort variant for entries that must not mask the original outcome. */
export async function recordPaymentQuietly(
  entry: Omit<PaymentAuditEntry, "ts">
): Promise<void> {
  try {
    await recordPayment(entry);
  } catch (error) {
    console.error("[payment-audit] Failed to write audit entry:", error);
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Run payment placements one at a time, so two concurrent requests cannot both
 * pass the spending-cap and double-payment checks before either is recorded.
 */
export function withPaymentLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}
