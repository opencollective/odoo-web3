import { OdooClient } from "../../../lib/odoo.ts";
import {
  PaymentRefusedError,
  billToPayable,
  checkExpectations,
  expenseToPayable,
  parsePayableRef,
  getPaymentLimits,
  needsPassphrase,
  type Payable,
} from "../../../lib/payment-policy.ts";
import { TooManyAttemptsError, verifyPassphrase } from "../../../lib/keystore.ts";
import type { PaymentAuditEntry } from "../../../lib/payment-ledger.ts";
import { corsHeaders } from "../shared.ts";

/** Who is on the other end of the connection, for the audit log. */
export interface RequestContext {
  ip?: string;
  forwardedFor?: string;
  userAgent?: string;
  /**
   * User name the proxy authenticated (HTTP basic auth or a forwarded-user
   * header). The app has no login of its own, so this is only as trustworthy
   * as the proxy in front of it.
   */
  user?: string;
}

/** Who made a payment request, as far as the server can tell. */
export interface PaymentActor {
  login: string;
  uid?: number;
}

/** Name the caller for the audit log from what the proxy tells us. */
export function proxyUser(headers: Headers): string | undefined {
  for (const name of ["x-forwarded-user", "x-auth-request-user", "remote-user"]) {
    const value = headers.get(name);
    if (value) return value.slice(0, 200);
  }
  const auth = headers.get("authorization");
  if (auth?.toLowerCase().startsWith("basic ")) {
    try {
      const user = atob(auth.slice(6).trim()).split(":")[0];
      if (user) return user.slice(0, 200);
    } catch {
      // not valid base64 — ignore
    }
  }
  return undefined;
}

export interface AuthorizedPayment {
  actor: PaymentActor;
  payable: Payable;
}

/**
 * Decide whether a payment request may proceed, and what exactly it pays.
 *
 *  - The Odoo instance and account are the ones configured on the server
 *    (ODOO_URL / ODOO_DATABASE / ODOO_USERNAME / ODOO_PASSWORD). Nothing sent by
 *    the browser is used: otherwise anyone could point the server at an Odoo of
 *    their own with a made-up bill.
 *  - Amount, IBAN and recipient come from the Odoo record, never from the request.
 */
export async function authorizePayment(
  body: Record<string, unknown>,
  ctx: RequestContext = {}
): Promise<AuthorizedPayment> {
  const url = process.env.ODOO_URL;
  const database = process.env.ODOO_DATABASE;
  const username = process.env.ODOO_USERNAME;
  const password = process.env.ODOO_PASSWORD;
  if (!url || !database || !username || !password) {
    throw new PaymentRefusedError(
      "odoo_not_configured",
      "Payments are disabled: ODOO_URL, ODOO_DATABASE, ODOO_USERNAME and ODOO_PASSWORD must be set on the server so bills can be verified.",
      503
    );
  }

  const actor: PaymentActor = { login: ctx.user || "unknown" };
  const ref = parsePayableRef(body.payable);

  const odoo = new OdooClient({ url, database, username, password });
  if (!(await odoo.authenticate())) {
    throw new PaymentRefusedError(
      "odoo_unavailable",
      "The server could not log in to Odoo to verify the bill.",
      502
    );
  }

  const payable =
    ref.type === "invoice"
      ? billToPayable(await odoo.getBillPaymentFacts(ref.id), ref.id)
      : expenseToPayable(await odoo.getExpensePaymentFacts(ref.id), ref.id);
  checkExpectations(payable, { amount: body.amount, iban: body.iban });

  return { actor, payable };
}

export function auditFields(
  ctx: RequestContext,
  actor?: PaymentActor,
  payable?: Payable
): Partial<PaymentAuditEntry> {
  return {
    key: payable?.key,
    label: payable?.label,
    amount: payable?.amount,
    iban: payable?.iban,
    recipient: payable?.recipientName,
    actor: actor?.login,
    actorUid: actor?.uid,
    ip: ctx.ip,
    forwardedFor: ctx.forwardedFor,
    userAgent: ctx.userAgent,
  };
}

export function refusalResponse(error: PaymentRefusedError): Response {
  return new Response(
    JSON.stringify({ error: error.message, code: error.code }),
    { status: error.status, headers: corsHeaders }
  );
}

export function isEthAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value);
}

/**
 * Payments above PAYMENT_PASSPHRASE_THRESHOLD_EUR need the keystore passphrase
 * sent with the request itself: an unlocked key alone is not enough.
 * Answers 423 so the UI shows its passphrase prompt.
 */
export async function requirePassphraseForLargePayment(
  payable: Payable,
  passphrase: unknown
): Promise<void> {
  const limits = getPaymentLimits();
  if (!needsPassphrase(payable.amount, limits)) return;

  if (typeof passphrase !== "string" || !passphrase) {
    throw new PaymentRefusedError(
      "passphrase_required",
      `Payments over €${limits.passphraseThresholdEur.toFixed(2)} need the passphrase to be entered again.`,
      423
    );
  }
  let valid: boolean;
  try {
    valid = await verifyPassphrase(passphrase);
  } catch (error) {
    if (error instanceof TooManyAttemptsError) {
      throw new PaymentRefusedError("too_many_attempts", error.message, 429);
    }
    throw error;
  }
  if (!valid) {
    throw new PaymentRefusedError("wrong_passphrase", "Wrong passphrase.", 403);
  }
}
