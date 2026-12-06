import { getStorageKey, ENV } from "../config.js";
import { isInvoicePaid, markInvoiceAsPaid } from "../utils/storage.js";

// Monerium payment service
// Custom error class for when the signing key needs unlocking
export class KeyLockedError extends Error {
  constructor() {
    super("Server signing key is locked.");
    this.name = "KeyLockedError";
  }
}

// Payments above the server's threshold need the passphrase sent with the
// payment itself. The passphrase the user just typed is kept in memory only
// (never stored) for a couple of minutes, so the retry that follows an unlock
// prompt can include it.
const PASSPHRASE_MEMORY_MS = 2 * 60 * 1000;
let rememberedPassphrase = null;

export const recentPassphrase = () => {
  if (rememberedPassphrase && Date.now() < rememberedPassphrase.until) {
    return rememberedPassphrase.value;
  }
  rememberedPassphrase = null;
  return undefined;
};

export const unlockServer = async (passphrase) => {
  const resp = await fetch("/api/unlock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ passphrase }),
  });
  if (!resp.ok) {
    const data = await resp.json();
    throw new Error(data.error || "Wrong passphrase");
  }
  rememberedPassphrase = {
    value: passphrase,
    until: Date.now() + PASSPHRASE_MEMORY_MS,
  };
};

/**
 * What the server is asked to pay: a reference to an Odoo record. The server
 * reads the amount, IBAN and recipient from Odoo itself and only pays bills
 * and expenses that are approved there.
 */
export const requirePayable = (invoice) => {
  const payable = invoice?.payable;
  if (
    !payable ||
    (payable.type !== "invoice" && payable.type !== "expense") ||
    !Number.isInteger(payable.id)
  ) {
    throw new Error(
      "Only bills and expenses approved in Odoo can be paid. Record this payment in Odoo first."
    );
  }
  return payable;
};

export const handlePay = async (
  invoice,
  memo,
  accountAddressOverride,
  walletSignMessage,
  recipientInfo = null, // { type: 'partner' | 'employee', name: string }
  force = false
) => {
  const payable = requirePayable(invoice);

  if (!invoice?.bank_account_number) {
    throw new Error("This invoice does not have a bank account number.");
  }

  // A bill Odoo reports as partially paid still has a remaining balance to pay,
  // so the (optimistic) local "paid" flag must not block paying the remainder.
  const isPartiallyPaid =
    invoice.payment_state === "partial" &&
    (invoice.amount_residual ?? 0) > 0;

  // Check if invoice was already paid
  if (!force && !isPartiallyPaid && isInvoicePaid(invoice.id)) {
    throw new Error("This invoice has already been paid.");
  }

  const storedConnection = localStorage.getItem(
    getStorageKey("monerium_connection")
  );

  if (!storedConnection) {
    throw new Error(
      "Connect to Monerium first from the Monerium page and set your payer account."
    );
  }

  let connection;
  try {
    connection = JSON.parse(storedConnection);
  } catch (err) {
    console.error("Failed to parse Monerium connection:", err);
    throw new Error(
      "Stored Monerium connection looks invalid. Please reconnect from the Monerium page."
    );
  }

  // Check if token is expired
  if (connection.expiresAt && Date.now() >= connection.expiresAt) {
    console.log("⏰ Token expired, clearing connection");
    localStorage.removeItem(getStorageKey("monerium_connection"));
    localStorage.removeItem(getStorageKey("monerium_oauth"));
    window.dispatchEvent(new Event("monerium-connection-updated"));
    throw new Error(
      "Your Monerium session has expired. Please reconnect from the Monerium page."
    );
  }

  const {
    accessToken,
    environment = "sandbox",
    accountAddress: storedAccountAddress,
  } = connection || {};

  // Determine expected environment from server config
  const expectedEnv =
    ENV.environment === "production" ? "production" : "sandbox";

  console.log(
    `🔗 Monerium payment - stored env: ${environment}, server env: ${expectedEnv}, accountAddress: ${
      storedAccountAddress || accountAddressOverride
    }`
  );

  // Validate environment matches server configuration
  if (environment !== expectedEnv) {
    throw new Error(
      `Environment mismatch: Monerium was connected in ${environment} mode, but server is running in ${expectedEnv} mode. ` +
        `Please disconnect and reconnect to Monerium from the Monerium page.`
    );
  }

  if (!accessToken) {
    throw new Error(
      "Missing Monerium access token. Reconnect from the Monerium page."
    );
  }

  const accountAddress = accountAddressOverride || storedAccountAddress;

  if (!accountAddress) {
    throw new Error(
      "Missing Monerium payer account. Set it from the Monerium page."
    );
  }

  // Use amount_residual (amount due) if available, otherwise fall back to amount_total
  const amountToPay = invoice.amount_residual ?? invoice.amount_total;

  // Prepare order payload.
  // Monerium requires the timestamp in full RFC3339 but accurate to the MINUTE:
  // the seconds field must be present but zeroed (":00"). Real seconds cause an
  // EIP-1271 hash/"address mismatch" (Monerium normalizes to the minute) and
  // dropping the seconds field is an "invalid timestamp format". Normalize the
  // IBAN (no spaces) too, so the signed message matches the canonical order
  // details (and the server's buildOrderMessage).
  // https://docs.monerium.com/whitelabel/#signing-an-order
  const normalizedIban = invoice.bank_account_number
    .toUpperCase()
    .replace(/\s/g, "");
  const ts = new Date();
  ts.setSeconds(0, 0);
  const messageToSign = `Send EUR ${amountToPay} to ${normalizedIban} at ${ts
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")}`;

  // Sign message with wallet if walletSignMessage is provided
  let signature = null;
  if (walletSignMessage && typeof walletSignMessage === "function") {
    try {
      signature = await walletSignMessage(messageToSign);
      console.log("✍️ Message signed with wallet:", signature);
    } catch (err) {
      console.error("Failed to sign with wallet:", err);
      throw new Error("Failed to sign message with wallet. Please try again.");
    }
  }

  // Only a reference to the Odoo record is sent. `amount` and `iban` are what
  // the user saw on screen: the server refuses if Odoo says otherwise.
  const orderPayload = {
    payable,
    amount: amountToPay,
    iban: invoice.bank_account_number,
    memo,
    accountAddress,
    // Only used when the server has no Monerium credentials of its own.
    accessToken: connection.serverManaged ? undefined : accessToken,
    passphrase: signature ? undefined : recentPassphrase(),
    signature: signature || undefined,
    // When the wallet signed client-side, the server MUST submit the exact same
    // message (same timestamp) — otherwise it rebuilds a different one and the
    // signature no longer matches ("signature no longer valid / address
    // mismatch"). For server-side signing, leave it unset so the server stamps
    // a fresh timestamp at signing time.
    message: signature ? messageToSign : undefined,
  };

  let response = await fetch("/api/monerium/order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(orderPayload),
  });

  // If the server signing key is locked, throw so the UI can prompt for passphrase
  if (response.status === 423) {
    throw new KeyLockedError();
  }

  const data = await response.json();

  if (!response.ok) {
    let msg = data.error || data.message || "Failed to place order";
    if (data.errors && data.errors.amount) {
      msg = `${data.errors.amount} (balance: €${data.errors.balance})`;
    }
    const error = new Error(msg);
    error.status = response.status;
    throw error;
  }

  // Mark invoice as paid in localStorage
  markInvoiceAsPaid(invoice.id);

  return data;
};
