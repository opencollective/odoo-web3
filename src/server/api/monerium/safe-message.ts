import { corsHeaders } from "../shared.ts";
import {
  proposeSafeMessage,
  getSafeMessageStatus,
  type SafeMessageStatus,
} from "../../../lib/safe-message.ts";
import type { SafeChain } from "../../../lib/safe.ts";
import { ENV } from "./utils.ts";
import {
  PaymentRefusedError,
  buildOrderMessage,
  verifyOrderMessage,
  type Payable,
} from "../../../lib/payment-policy.ts";
import { recordPaymentQuietly } from "../../../lib/payment-ledger.ts";
import {
  auditFields,
  authorizePayment,
  isEthAddress,
  refusalResponse,
  requirePassphraseForLargePayment,
  type PaymentActor,
  type RequestContext,
} from "./payable.ts";

// Kept as an export for callers/tests that build the message directly.
export { buildOrderMessage };

const chain = (): SafeChain => (ENV === "production" ? "gnosis" : "chiado");

function errorResponse(error: unknown, status = 500): Response {
  const message =
    error instanceof Error ? error.message : "Internal server error";
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: corsHeaders,
  });
}

function statusResponse(status: SafeMessageStatus): Response {
  return new Response(JSON.stringify(status), {
    status: 200,
    headers: corsHeaders,
  });
}

/**
 * POST /api/monerium/safe-message
 * Sign the Monerium order message for one approved Odoo bill or expense with
 * the server key and, for multisig Safes, propose it to the Safe Transaction
 * Service so the other owners can co-sign.
 *
 * Body: { payable, accountAddress, message?, amount?, iban?, passphrase? }
 *
 * The server key only ever signs "Send EUR <amount due> to <IBAN in Odoo> at
 * <time>" for a bill it has just verified in Odoo. A `message` from the caller
 * (a retry reusing the frozen timestamp) is accepted only if it is exactly that.
 */
export async function handleSafeMessagePropose(
  req: Request,
  ctx: RequestContext = {}
): Promise<Response> {
  if (req.method !== "POST") {
    return errorResponse(new Error("Method not allowed"), 405);
  }

  let actor: PaymentActor | undefined;
  let payable: Payable | undefined;
  let accountAddress: string | undefined;

  try {
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      throw new PaymentRefusedError("invalid_body", "Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object") {
      throw new PaymentRefusedError("invalid_body", "Invalid JSON body", 400);
    }
    if (!isEthAddress(body.accountAddress)) {
      throw new PaymentRefusedError(
        "invalid_account",
        "Missing or invalid accountAddress.",
        400
      );
    }
    accountAddress = body.accountAddress;

    ({ actor, payable } = await authorizePayment(body, ctx));

    let message: string;
    if (body.message) {
      verifyOrderMessage(body.message, payable);
      message = body.message as string;
    } else {
      message = buildOrderMessage(String(payable.amount), payable.iban);
    }

    await requirePassphraseForLargePayment(payable, body.passphrase);

    let status: SafeMessageStatus;
    try {
      status = await proposeSafeMessage(message, accountAddress, chain());
    } catch (error) {
      // Surface a locked keystore as 423 so the UI can prompt for the passphrase.
      if (
        error instanceof Error &&
        error.message.includes("Signing key not available")
      ) {
        throw new PaymentRefusedError("key_locked", error.message, 423);
      }
      throw error;
    }

    await recordPaymentQuietly({
      event: "signature_proposed",
      ...auditFields(ctx, actor, payable),
      accountAddress,
      signedBy: "server-key",
    });
    return statusResponse(status);
  } catch (error) {
    if (error instanceof PaymentRefusedError) {
      await recordPaymentQuietly({
        event: "refused",
        ...auditFields(ctx, actor ?? { login: ctx.user || "unknown" }, payable),
        accountAddress,
        code: error.code,
        error: error.message,
      });
      return refusalResponse(error);
    }
    console.error("Safe message proposal error:", error);
    return errorResponse(error);
  }
}

/**
 * POST /api/monerium/safe-message/status
 * Poll the Safe Transaction Service for the current signature count of a
 * previously proposed message. Read-only: this never signs anything.
 *
 * Body: { message, accountAddress }
 */
export async function handleSafeMessageStatus(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return errorResponse(new Error("Method not allowed"), 405);
  }
  try {
    const body = await req.json();
    const { message, accountAddress } = body;
    if (typeof message !== "string" || !message || !isEthAddress(accountAddress)) {
      return errorResponse(
        new Error("Missing required fields: message, accountAddress"),
        400
      );
    }
    const status = await getSafeMessageStatus(message, accountAddress, chain());
    return statusResponse(status);
  } catch (error) {
    return errorResponse(error);
  }
}
