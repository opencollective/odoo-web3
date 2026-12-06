import { privateKeyToAccount } from "viem/accounts";
import { signMessage } from "../../../lib/safe.ts";
import { corsHeaders } from "../shared.ts";
import { ENV, moneriumBaseUrl, resolveMoneriumToken } from "./utils.ts";
import { getPrivateKey } from "../../../lib/keystore.ts";
import {
  PaymentRefusedError,
  buildOrderMessage,
  checkDailyLimit,
  getPaymentLimits,
  recentPaymentsFor,
  verifyOrderMessage,
  type Payable,
} from "../../../lib/payment-policy.ts";
import {
  getPlacedPayments,
  recordPayment,
  recordPaymentQuietly,
  withPaymentLock,
} from "../../../lib/payment-ledger.ts";
import {
  auditFields,
  authorizePayment,
  isEthAddress,
  refusalResponse,
  requirePassphraseForLargePayment,
  type PaymentActor,
  type RequestContext,
} from "./payable.ts";

const MONERIUM_ACCEPT = "application/vnd.monerium.api-v2+json";

/** Sign an order message with the server key (directly, or as a Safe owner). */
async function signWithServerKey(
  message: string,
  accountAddress: string,
  chain: "gnosis" | "chiado"
): Promise<string> {
  let privateKey = await getPrivateKey();
  if (!privateKey) {
    throw new PaymentRefusedError(
      "key_locked",
      "Server signing key is locked. Unlock via /api/unlock or connect a wallet to sign.",
      423
    );
  }
  if (!privateKey.startsWith("0x")) privateKey = `0x${privateKey}`;

  const account = privateKeyToAccount(privateKey as `0x${string}`);
  if (accountAddress.toLowerCase() === account.address.toLowerCase()) {
    return account.signMessage({ message });
  }
  return signMessage(message, accountAddress, chain);
}

/**
 * An earlier order for the same bill blocks a new one, unless Monerium rejected
 * it. If its state cannot be checked, assume it went through.
 */
async function assertNotRecentlyPaid(
  payable: Payable,
  token: string
): Promise<void> {
  const limits = getPaymentLimits();
  const earlier = recentPaymentsFor(
    await getPlacedPayments(),
    payable.key,
    limits,
    new Date()
  );
  for (const payment of earlier) {
    let rejected = false;
    if (payment.orderId) {
      try {
        const response = await fetch(
          `${moneriumBaseUrl()}/orders/${encodeURIComponent(payment.orderId)}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: MONERIUM_ACCEPT,
            },
          }
        );
        if (response.ok) {
          rejected = (await response.json()).state === "rejected";
        }
      } catch {
        rejected = false;
      }
    }
    if (!rejected) {
      throw new PaymentRefusedError(
        "recently_paid",
        `${payable.label} was already paid from this app on ${payment.ts.slice(0, 10)}${
          payment.orderId ? ` (Monerium order ${payment.orderId})` : ""
        }. Odoo will show it as paid once the bank transaction is reconciled.`,
        409
      );
    }
  }
}

/**
 * POST /api/monerium/order
 * Pay one approved Odoo bill or expense.
 *
 * Body: {
 *   payable: { type: "invoice" | "expense", id },   // what to pay
 *   accountAddress,                                 // Monerium account to pay from
 *   memo?,
 *   amount?, iban?,     // what the user saw; refused if Odoo disagrees
 *   signature?, message?, // a signature collected elsewhere (wallet / Safe owners)
 *   passphrase?,        // required again above PAYMENT_PASSPHRASE_THRESHOLD_EUR
 *   accessToken?        // only used when the server has no Monerium credentials
 * }
 *
 * The amount, IBAN and recipient are read from Odoo by the server.
 */
export async function handleMoneriumOrderPlacement(
  req: Request,
  ctx: RequestContext = {}
): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: corsHeaders,
    });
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
    const authorized = payable;

    const providedSignature =
      typeof body.signature === "string" && body.signature
        ? body.signature
        : null;

    // A signature collected elsewhere is only usable for the message it signed,
    // and that message must be an order for exactly this bill.
    let amountText = String(authorized.amount);
    let message: string;
    if (providedSignature) {
      if (!/^0x[a-fA-F0-9]*$/.test(providedSignature)) {
        throw new PaymentRefusedError("invalid_signature", "Invalid signature.", 400);
      }
      amountText = verifyOrderMessage(body.message, authorized);
      message = body.message as string;
    } else {
      await requirePassphraseForLargePayment(authorized, body.passphrase);
      message = buildOrderMessage(amountText, authorized.iban);
    }

    const token = await resolveMoneriumToken(body.accessToken);
    if (!token) {
      throw new PaymentRefusedError(
        "monerium_not_connected",
        "Monerium is not connected. Configure MONERIUM_CLIENT_SECRET on the server or connect from the Monerium page.",
        401
      );
    }

    const chain = ENV === "production" ? "gnosis" : "chiado";
    const memo =
      typeof body.memo === "string" && body.memo.trim()
        ? body.memo.trim().slice(0, 140)
        : authorized.defaultMemo.slice(0, 140);

    return await withPaymentLock(async () => {
      checkDailyLimit(
        await getPlacedPayments(),
        authorized.amount,
        getPaymentLimits(),
        new Date()
      );
      await assertNotRecentlyPaid(authorized, token);

      const signature =
        providedSignature ??
        (await signWithServerKey(message, accountAddress as string, chain));
      const signedBy = providedSignature ? "provided-signature" : "server-key";

      // Written before any money moves: if the audit log is unwritable, stop.
      await recordPayment({
        event: "order_attempt",
        ...auditFields(ctx, actor, authorized),
        accountAddress,
        signedBy,
      });

      const orderResponse = await fetch(`${moneriumBaseUrl()}/orders`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: MONERIUM_ACCEPT,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: amountText,
          currency: "eur",
          message,
          signature,
          address: accountAddress,
          chain,
          counterpart: {
            identifier: { standard: "iban", iban: authorized.iban },
            details: authorized.counterpart,
          },
          memo,
          kind: "redeem",
        }),
      });
      const orderData = await orderResponse.json().catch(() => ({}));

      if (!orderResponse.ok) {
        await recordPaymentQuietly({
          event: "order_failed",
          ...auditFields(ctx, actor, authorized),
          accountAddress,
          signedBy,
          error: `Monerium HTTP ${orderResponse.status}: ${
            orderData.message || orderData.error || "order rejected"
          }`,
        });
        return new Response(JSON.stringify(orderData), {
          status: orderResponse.status,
          headers: corsHeaders,
        });
      }

      await recordPaymentQuietly({
        event: "order_placed",
        ...auditFields(ctx, actor, authorized),
        accountAddress,
        signedBy,
        orderId: orderData.id,
      });

      return new Response(JSON.stringify(orderData), {
        status: 200,
        headers: corsHeaders,
      });
    });
  } catch (error) {
    const refusal = error instanceof PaymentRefusedError ? error : null;
    const who: PaymentActor = actor ?? { login: ctx.user || "unknown" };
    const message =
      error instanceof Error ? error.message : "Internal server error";

    await recordPaymentQuietly({
      event: refusal ? "refused" : "order_failed",
      ...auditFields(ctx, who, payable),
      accountAddress,
      code: refusal?.code,
      error: message,
    });

    if (refusal) return refusalResponse(refusal);
    console.error("Order placement error:", error);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: corsHeaders,
    });
  }
}
