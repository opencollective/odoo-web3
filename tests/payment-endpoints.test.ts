import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encrypt, unlock, lock, isUnlocked, verifyPassphrase, TooManyAttemptsError } from "../src/lib/keystore.ts";
import { handleMoneriumOrderPlacement } from "../src/server/api/monerium/order.ts";
import { proxyUser } from "../src/server/api/monerium/payable.ts";
import { handleSafeMessagePropose } from "../src/server/api/monerium/safe-message.ts";

// These tests exercise the refusal paths only: every request here is rejected
// before the server would contact Odoo or Monerium, so nothing leaves the machine.

const post = (body: unknown) =>
  new Request("http://localhost/api/monerium/order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const ACCOUNT = "0x" + "ab".repeat(20);
const saved: Record<string, string | undefined> = {};
let dataDir: string;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "payments-test-"));
  for (const name of ["DATA_DIR", "ODOO_URL", "ODOO_DATABASE", "ODOO_USERNAME", "ODOO_PASSWORD", "PRIVATE_KEY_ENCRYPTED", "KEY_AUTO_LOCK_MINUTES"]) {
    saved[name] = process.env[name];
  }
  process.env.DATA_DIR = dataDir;
});

afterAll(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(dataDir, { recursive: true, force: true });
});

describe("payment endpoints refuse requests that do not name an approved Odoo record", () => {
  test("the old free-form payload (amount + IBAN from the browser) is refused", async () => {
    process.env.ODOO_URL = "https://example.invalid";
    process.env.ODOO_DATABASE = "sandbox";
    process.env.ODOO_USERNAME = "server";
    process.env.ODOO_PASSWORD = "secret";
    const res = await handleMoneriumOrderPlacement(
      post({
        amount: 4900,
        iban: "CH7108781000237699200",
        companyName: "Anyone",
        environment: "production",
        accessToken: "stolen-token",
        accountAddress: ACCOUNT,
      }),
      { ip: "203.0.113.9", user: "alice" }
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_payable");
  });

  test("payments are disabled when the server has no pinned Odoo instance", async () => {
    delete process.env.ODOO_URL;
    const res = await handleMoneriumOrderPlacement(
      post({
        payable: { type: "invoice", id: 1 },
        accountAddress: ACCOUNT,
      })
    );
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("odoo_not_configured");
    process.env.ODOO_URL = "https://example.invalid";
  });

  test("the signing endpoint no longer signs a message chosen by the caller", async () => {
    const res = await handleSafeMessagePropose(
      post({
        message: "Send EUR 4900 to CH7108781000237699200 at 2026-12-06T10:15:00Z",
        accountAddress: ACCOUNT,
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_payable");
  });

  test("refusals are written to the audit log with the caller's IP", async () => {
    const lines = (await Bun.file(join(dataDir, "payments.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines[0]).toMatchObject({
      event: "refused",
      code: "invalid_payable",
      ip: "203.0.113.9",
      actor: "alice",
      accountAddress: ACCOUNT,
    });
  });
});

describe("keystore", () => {
  const PASSPHRASE = "correct horse battery staple";

  beforeAll(async () => {
    process.env.PRIVATE_KEY_ENCRYPTED = await encrypt("11".repeat(32), PASSPHRASE);
  });

  test("locks itself again after KEY_AUTO_LOCK_MINUTES", async () => {
    process.env.KEY_AUTO_LOCK_MINUTES = "0.0005"; // 30 ms
    expect(await unlock(PASSPHRASE)).toBe(true);
    expect(isUnlocked()).toBe(true);
    await Bun.sleep(60);
    expect(isUnlocked()).toBe(false);
  });

  test("checking a passphrase does not unlock the key", async () => {
    lock();
    expect(await verifyPassphrase(PASSPHRASE)).toBe(true);
    expect(isUnlocked()).toBe(false);
  });

  test("repeated wrong passphrases are blocked, even for the right one", async () => {
    for (let i = 0; i < 5; i++) {
      expect(await unlock("wrong")).toBe(false);
    }
    expect(unlock(PASSPHRASE)).rejects.toBeInstanceOf(TooManyAttemptsError);
    expect(isUnlocked()).toBe(false);
  });
});

test("the audit log names the user the proxy authenticated", () => {
  expect(proxyUser(new Headers({ authorization: `Basic ${btoa("alice:pw")}` }))).toBe("alice");
  expect(proxyUser(new Headers({ "x-forwarded-user": "bob" }))).toBe("bob");
  expect(proxyUser(new Headers())).toBeUndefined();
});
