/**
 * Payment policy: what the server is willing to pay, and how much.
 *
 * The browser never decides the amount or the destination of a payment. It only
 * names an Odoo record ("bill 123"); everything else is read from Odoo by the
 * server and checked here. This file is pure (no network, no disk) so the rules
 * can be unit-tested.
 */
import type { BillPaymentFacts, ExpensePaymentFacts } from "./odoo.ts";

export type PayableType = "invoice" | "expense";

export interface PayableRef {
  type: PayableType;
  id: number;
}

export interface Payable {
  ref: PayableRef;
  /** Stable identifier used in the audit log, e.g. "invoice:123". */
  key: string;
  /** Human-readable reference, e.g. the bill number. */
  label: string;
  /** Amount to pay in EUR, rounded to cents. */
  amount: number;
  /** Destination IBAN, normalized (upper case, no spaces). */
  iban: string;
  recipientName: string;
  counterpart:
    | { companyName: string }
    | { firstName: string; lastName: string };
  defaultMemo: string;
}

/** A payment the server refuses to make. `status` is the HTTP status to return. */
export class PaymentRefusedError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "PaymentRefusedError";
    this.code = code;
    this.status = status;
  }
}

const refuse = (code: string, message: string, status = 403): never => {
  throw new PaymentRefusedError(code, message, status);
};

export function normalizeIban(iban: string): string {
  return iban.toUpperCase().replace(/\s/g, "");
}

/** ISO 13616 mod-97 check. */
export function isValidIban(input: string): boolean {
  const iban = normalizeIban(input);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = ch >= "A" ? (ch.charCodeAt(0) - 55).toString() : ch;
    for (const digit of value) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder === 1;
}

export function roundCents(amount: number): number {
  return Math.round(amount * 100) / 100;
}

export function parsePayableRef(input: unknown): PayableRef {
  const ref = input as { type?: unknown; id?: unknown } | null | undefined;
  const id = typeof ref?.id === "string" ? Number(ref.id) : ref?.id;
  if (
    !ref ||
    (ref.type !== "invoice" && ref.type !== "expense") ||
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0
  ) {
    return refuse(
      "invalid_payable",
      "Only Odoo bills and expenses can be paid: send payable { type: 'invoice' | 'expense', id }.",
      400
    );
  }
  return { type: ref.type as PayableType, id };
}

function requireEur(currency: string | undefined, what: string) {
  if (currency !== "EUR") {
    refuse(
      "not_eur",
      `${what} is in ${currency || "an unknown currency"}; only EUR can be paid.`
    );
  }
}

function requireIban(iban: string | undefined, what: string): string {
  if (!iban) {
    return refuse("no_iban", `${what} has no bank account in Odoo.`);
  }
  if (!isValidIban(iban)) {
    return refuse(
      "invalid_iban",
      `The bank account recorded in Odoo for ${what} is not a valid IBAN.`
    );
  }
  return normalizeIban(iban);
}

function requireAmount(amount: number, what: string): number {
  const rounded = roundCents(amount);
  if (!Number.isFinite(rounded) || rounded <= 0) {
    return refuse("nothing_due", `${what} has nothing left to pay.`);
  }
  return rounded;
}

/**
 * A vendor bill may be paid only when Odoo says it is approved (posted) and
 * still has an open balance. The amount is the open balance, the destination is
 * the bank account recorded on the bill.
 */
export function billToPayable(facts: BillPaymentFacts | null, id: number): Payable {
  if (!facts) return refuse("not_found", `Bill ${id} not found in Odoo.`, 404);
  const what = `Bill ${facts.name || id}`;

  if (facts.move_type !== "in_invoice") {
    refuse("not_a_bill", `${what} is not a vendor bill.`);
  }
  if (facts.state !== "posted") {
    refuse(
      "not_approved",
      `${what} is not approved in Odoo (state: ${facts.state || "unknown"}).`
    );
  }
  if (facts.payment_state !== "not_paid" && facts.payment_state !== "partial") {
    refuse(
      "already_paid",
      `${what} is not awaiting payment in Odoo (payment state: ${
        facts.payment_state || "unknown"
      }).`
    );
  }
  requireEur(facts.currency, what);
  const amount = requireAmount(facts.amount_residual, what);
  const iban = requireIban(facts.iban, what);
  const recipientName = (
    facts.account_holder ||
    facts.partner_name ||
    ""
  ).trim();
  if (!recipientName) refuse("no_recipient", `${what} has no supplier name.`);

  return {
    ref: { type: "invoice", id: facts.id },
    key: `invoice:${facts.id}`,
    label: facts.name || `bill ${facts.id}`,
    amount,
    iban,
    recipientName,
    counterpart: { companyName: recipientName },
    defaultMemo: facts.ref || facts.name || "",
  };
}

/** Expense states in which Odoo considers the expense approved but unpaid. */
const APPROVED_EXPENSE_STATES = new Set(["approve", "approved", "post", "posted"]);

/**
 * An employee expense may be reimbursed only when it is approved in Odoo, was
 * paid by the employee, and the employee has a bank account in Odoo.
 */
export function expenseToPayable(
  facts: ExpensePaymentFacts | null,
  id: number
): Payable {
  if (!facts) return refuse("not_found", `Expense ${id} not found in Odoo.`, 404);
  const what = `Expense ${facts.name || id}`;

  if (!APPROVED_EXPENSE_STATES.has(facts.state)) {
    refuse(
      "not_approved",
      `${what} is not approved and awaiting payment in Odoo (state: ${
        facts.state || "unknown"
      }).`
    );
  }
  if (facts.payment_mode && facts.payment_mode !== "own_account") {
    refuse(
      "not_reimbursable",
      `${what} was paid by the company and is not reimbursable.`
    );
  }
  requireEur(facts.currency, what);
  const amount = requireAmount(facts.total_amount, what);
  const iban = requireIban(facts.iban, what);
  const recipientName = (facts.employee_name || "").trim();
  if (!recipientName) refuse("no_recipient", `${what} has no employee.`);

  const parts = recipientName.split(/\s+/);
  return {
    ref: { type: "expense", id: facts.id },
    key: `expense:${facts.id}`,
    label: facts.name || `expense ${facts.id}`,
    amount,
    iban,
    recipientName,
    counterpart:
      parts.length > 1
        ? { firstName: parts[0], lastName: parts.slice(1).join(" ") }
        : { companyName: recipientName },
    defaultMemo: facts.name || "",
  };
}

/**
 * The browser may say what the user saw on screen. If Odoo disagrees (the bill
 * changed, or the UI offered another recipient) refuse rather than silently pay
 * something the user did not confirm.
 */
export function checkExpectations(
  payable: Payable,
  expected: { amount?: unknown; iban?: unknown }
): void {
  if (expected.amount != null && expected.amount !== "") {
    const amount = Number(expected.amount);
    if (!Number.isFinite(amount) || Math.abs(amount - payable.amount) > 0.005) {
      refuse(
        "amount_mismatch",
        `Odoo says €${payable.amount.toFixed(2)} is due for ${payable.label}, not €${expected.amount}. Reload and try again.`,
        409
      );
    }
  }
  if (typeof expected.iban === "string" && expected.iban) {
    if (normalizeIban(expected.iban) !== payable.iban) {
      refuse(
        "iban_mismatch",
        `Payments can only go to the bank account recorded in Odoo for ${payable.label} (${payable.iban}).`,
        409
      );
    }
  }
}

// Monerium requires the order-message timestamp in full RFC3339 format but
// accurate to the MINUTE: the seconds field must be present yet zeroed (":00").
// https://docs.monerium.com/whitelabel/#signing-an-order
export function minuteTimestamp(date: Date): string {
  const d = new Date(date.getTime());
  d.setSeconds(0, 0);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Build the exact message Monerium expects to be signed for an order. */
export function buildOrderMessage(
  amount: number | string,
  iban: string,
  date: Date = new Date()
): string {
  return `Send EUR ${amount} to ${normalizeIban(iban)} at ${minuteTimestamp(date)}`;
}

const ORDER_MESSAGE_RE =
  /^Send EUR (\d+(?:\.\d+)?) to ([A-Z0-9]+) at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z)$/;

/**
 * Check that a message signed earlier (by a wallet, or while collecting Safe
 * signatures) is an order for exactly this payable. The server key must never
 * sign, and the server must never submit, anything else.
 * Returns the amount exactly as written in the message.
 */
export function verifyOrderMessage(message: unknown, payable: Payable): string {
  const match = typeof message === "string" ? ORDER_MESSAGE_RE.exec(message) : null;
  if (!match) {
    return refuse(
      "invalid_message",
      "The order message is not a valid Monerium order message.",
      400
    );
  }
  const [, amount, iban, timestamp] = match;
  if (
    Math.abs(Number(amount) - payable.amount) > 0.005 ||
    iban !== payable.iban ||
    Number.isNaN(Date.parse(timestamp))
  ) {
    return refuse(
      "message_mismatch",
      `The signed order message does not match what Odoo says is due for ${payable.label} (€${payable.amount.toFixed(2)} to ${payable.iban}).`,
      409
    );
  }
  return amount;
}

// --- Limits ---------------------------------------------------------------

export interface PaymentLimits {
  /** Maximum total placed in any 24h window. 0 disables the cap. */
  dailyLimitEur: number;
  /** Payments above this need the passphrase with the request. 0 disables. */
  passphraseThresholdEur: number;
  /** A payable paid within this many days is not paid again. */
  repeatBlockDays: number;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function getPaymentLimits(): PaymentLimits {
  return {
    dailyLimitEur: envNumber("PAYMENT_DAILY_LIMIT_EUR", 5000),
    passphraseThresholdEur: envNumber("PAYMENT_PASSPHRASE_THRESHOLD_EUR", 1000),
    repeatBlockDays: envNumber("PAYMENT_REPEAT_BLOCK_DAYS", 30),
  };
}

export interface PlacedPayment {
  ts: string;
  key: string;
  amount: number;
  orderId?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function spentInLast24h(placed: PlacedPayment[], now: Date): number {
  const since = now.getTime() - DAY_MS;
  return roundCents(
    placed
      .filter((p) => Date.parse(p.ts) > since)
      .reduce((sum, p) => sum + p.amount, 0)
  );
}

export function checkDailyLimit(
  placed: PlacedPayment[],
  amount: number,
  limits: PaymentLimits,
  now: Date
): void {
  if (limits.dailyLimitEur <= 0) return;
  const spent = spentInLast24h(placed, now);
  if (roundCents(spent + amount) > limits.dailyLimitEur) {
    refuse(
      "daily_limit",
      `Daily spending cap reached: €${spent.toFixed(2)} paid in the last 24h, this payment of €${amount.toFixed(2)} would exceed the €${limits.dailyLimitEur.toFixed(2)} cap (PAYMENT_DAILY_LIMIT_EUR).`,
      429
    );
  }
}

/**
 * Orders already placed for this payable that Odoo has not caught up with yet.
 * Odoo only marks a bill paid once the bank line is reconciled, so without this
 * the same approved bill could be paid again and again in the meantime.
 */
export function recentPaymentsFor(
  placed: PlacedPayment[],
  key: string,
  limits: PaymentLimits,
  now: Date
): PlacedPayment[] {
  const since = now.getTime() - limits.repeatBlockDays * DAY_MS;
  return placed.filter((p) => p.key === key && Date.parse(p.ts) > since);
}

export function needsPassphrase(amount: number, limits: PaymentLimits): boolean {
  return limits.passphraseThresholdEur > 0 && amount > limits.passphraseThresholdEur;
}
