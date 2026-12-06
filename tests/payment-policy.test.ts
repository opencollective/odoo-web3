import { test, expect, describe } from "bun:test";
import {
  PaymentRefusedError,
  billToPayable,
  buildOrderMessage,
  checkDailyLimit,
  checkExpectations,
  expenseToPayable,
  isValidIban,
  needsPassphrase,
  parsePayableRef,
  recentPaymentsFor,
  verifyOrderMessage,
  type PaymentLimits,
} from "../src/lib/payment-policy.ts";
import type {
  BillPaymentFacts,
  ExpensePaymentFacts,
} from "../src/lib/odoo.ts";

// Pure rules only: no Odoo, no Monerium, no network.

const IBAN = "DE89 3704 0044 0532 0130 00";
const IBAN_NORMALIZED = "DE89370400440532013000";

const bill = (over: Partial<BillPaymentFacts> = {}): BillPaymentFacts => ({
  id: 42,
  name: "BILL/2026/0042",
  ref: "INV-7",
  state: "posted",
  payment_state: "not_paid",
  move_type: "in_invoice",
  partner_name: "Acme GmbH",
  amount_residual: 120.5,
  currency: "EUR",
  iban: IBAN,
  ...over,
});

const expense = (over: Partial<ExpensePaymentFacts> = {}): ExpensePaymentFacts => ({
  id: 7,
  name: "Train ticket",
  state: "approved",
  payment_mode: "own_account",
  employee_name: "Ada Lovelace",
  total_amount: 35,
  currency: "EUR",
  iban: IBAN,
  ...over,
});

const refusal = (fn: () => unknown): PaymentRefusedError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof PaymentRefusedError) return error;
    throw error;
  }
  throw new Error("Expected the payment to be refused");
};

const limits: PaymentLimits = {
  dailyLimitEur: 5000,
  passphraseThresholdEur: 1000,
  repeatBlockDays: 30,
};

describe("payable reference", () => {
  test("accepts an Odoo bill or expense id", () => {
    expect(parsePayableRef({ type: "invoice", id: 42 })).toEqual({ type: "invoice", id: 42 });
    expect(parsePayableRef({ type: "expense", id: "7" })).toEqual({ type: "expense", id: 7 });
  });

  test("refuses anything that is not an Odoo record", () => {
    for (const bad of [
      undefined,
      null,
      {},
      { type: "contact", id: 1 },
      { type: "invoice", id: "refund-1-2" },
      { type: "invoice", id: -1 },
      { type: "invoice", id: 1.5 },
    ]) {
      expect(refusal(() => parsePayableRef(bad)).code).toBe("invalid_payable");
    }
  });
});

describe("vendor bills", () => {
  test("an approved, unpaid bill pays its open balance to the IBAN in Odoo", () => {
    const payable = billToPayable(bill(), 42);
    expect(payable.key).toBe("invoice:42");
    expect(payable.amount).toBe(120.5);
    expect(payable.iban).toBe(IBAN_NORMALIZED);
    expect(payable.counterpart).toEqual({ companyName: "Acme GmbH" });
  });

  test("a partially paid bill pays only what is left", () => {
    const payable = billToPayable(
      bill({ payment_state: "partial", amount_residual: 20.004 }),
      42
    );
    expect(payable.amount).toBe(20);
  });

  test("refuses bills that are not approved (draft or cancelled)", () => {
    expect(refusal(() => billToPayable(bill({ state: "draft" }), 42)).code).toBe("not_approved");
    expect(refusal(() => billToPayable(bill({ state: "cancel" }), 42)).code).toBe("not_approved");
  });

  test("refuses bills already paid or being paid", () => {
    for (const payment_state of ["paid", "in_payment", "reversed", ""]) {
      expect(refusal(() => billToPayable(bill({ payment_state }), 42)).code).toBe("already_paid");
    }
  });

  test("refuses customer invoices and other journal entries", () => {
    for (const move_type of ["out_invoice", "out_refund", "in_refund", "entry"]) {
      expect(refusal(() => billToPayable(bill({ move_type }), 42)).code).toBe("not_a_bill");
    }
  });

  test("refuses unknown bills, other currencies, nothing due, bad or missing IBAN", () => {
    expect(refusal(() => billToPayable(null, 42)).code).toBe("not_found");
    expect(refusal(() => billToPayable(bill({ currency: "USD" }), 42)).code).toBe("not_eur");
    expect(refusal(() => billToPayable(bill({ amount_residual: 0 }), 42)).code).toBe("nothing_due");
    expect(refusal(() => billToPayable(bill({ iban: undefined }), 42)).code).toBe("no_iban");
    expect(refusal(() => billToPayable(bill({ iban: "DE00370400440532013000" }), 42)).code).toBe("invalid_iban");
  });
});

describe("employee expenses", () => {
  test("an approved expense is reimbursed to the employee's IBAN", () => {
    const payable = expenseToPayable(expense(), 7);
    expect(payable.key).toBe("expense:7");
    expect(payable.amount).toBe(35);
    expect(payable.counterpart).toEqual({ firstName: "Ada", lastName: "Lovelace" });
  });

  test("refuses expenses that are not approved, or already paid", () => {
    for (const state of ["draft", "submitted", "reported", "refused", "paid", "done", "in_payment"]) {
      expect(refusal(() => expenseToPayable(expense({ state }), 7)).code).toBe("not_approved");
    }
  });

  test("refuses expenses the company paid itself", () => {
    expect(
      refusal(() => expenseToPayable(expense({ payment_mode: "company_account" }), 7)).code
    ).toBe("not_reimbursable");
  });
});

describe("what the user saw vs what Odoo says", () => {
  const payable = billToPayable(bill(), 42);

  test("matching amount and IBAN pass", () => {
    checkExpectations(payable, { amount: 120.5, iban: IBAN });
    checkExpectations(payable, {});
  });

  test("a different amount or IBAN is refused, never silently replaced", () => {
    expect(refusal(() => checkExpectations(payable, { amount: 9999 })).code).toBe("amount_mismatch");
    expect(
      refusal(() => checkExpectations(payable, { iban: "CH7108781000237699200" })).code
    ).toBe("iban_mismatch");
  });
});

describe("order message", () => {
  const payable = billToPayable(bill(), 42);
  const at = new Date("2026-12-06T10:15:42Z");

  test("is built with the seconds zeroed", () => {
    expect(buildOrderMessage("120.5", IBAN, at)).toBe(
      `Send EUR 120.5 to ${IBAN_NORMALIZED} at 2026-12-06T10:15:00Z`
    );
  });

  test("a message for this bill is accepted", () => {
    expect(verifyOrderMessage(buildOrderMessage("120.5", IBAN, at), payable)).toBe("120.5");
  });

  test("a message for another amount or IBAN is refused", () => {
    expect(
      refusal(() => verifyOrderMessage(buildOrderMessage("5000", IBAN, at), payable)).code
    ).toBe("message_mismatch");
    expect(
      refusal(() =>
        verifyOrderMessage(buildOrderMessage("120.5", "CH7108781000237699200", at), payable)
      ).code
    ).toBe("message_mismatch");
  });

  test("arbitrary text is never accepted for signing", () => {
    for (const message of [
      "I authorize the transfer of this Safe",
      `Send EUR 120.5 to ${IBAN_NORMALIZED} at 2026-12-06T10:15:00Z and everything else`,
      "",
      undefined,
      { toString: () => "Send EUR 1 to X at Y" },
    ]) {
      expect(refusal(() => verifyOrderMessage(message, payable)).code).toBe("invalid_message");
    }
  });
});

describe("limits", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();

  test("daily cap counts the last 24 hours only", () => {
    const placed = [
      { ts: hoursAgo(30), key: "invoice:1", amount: 4000 },
      { ts: hoursAgo(2), key: "invoice:2", amount: 3000 },
    ];
    checkDailyLimit(placed, 2000, limits, now);
    expect(refusal(() => checkDailyLimit(placed, 2000.01, limits, now)).code).toBe("daily_limit");
  });

  test("a cap of 0 disables it", () => {
    checkDailyLimit([], 1_000_000, { ...limits, dailyLimitEur: 0 }, now);
  });

  test("a bill paid recently is reported, an old or different one is not", () => {
    const placed = [
      { ts: hoursAgo(24 * 40), key: "invoice:42", amount: 120.5 },
      { ts: hoursAgo(5), key: "invoice:42", amount: 120.5, orderId: "abc" },
      { ts: hoursAgo(5), key: "invoice:43", amount: 10 },
    ];
    const recent = recentPaymentsFor(placed, "invoice:42", limits, now);
    expect(recent.map((p) => p.orderId)).toEqual(["abc"]);
  });

  test("large payments need the passphrase again", () => {
    expect(needsPassphrase(1000, limits)).toBe(false);
    expect(needsPassphrase(1000.01, limits)).toBe(true);
    expect(needsPassphrase(1_000_000, { ...limits, passphraseThresholdEur: 0 })).toBe(false);
  });
});

test("IBAN checksum", () => {
  expect(isValidIban(IBAN)).toBe(true);
  expect(isValidIban("GB82 WEST 1234 5698 7654 32")).toBe(true);
  expect(isValidIban("DE89370400440532013001")).toBe(false);
  expect(isValidIban("not an iban")).toBe(false);
});
