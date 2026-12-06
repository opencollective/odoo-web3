# odoo-web3

Web app to sync blockchain token transfers (EURe on Gnosis) into Odoo bank journals, enrich them with Monerium SEPA metadata, and auto-reconcile with invoices.

## Features

- Sync ERC-20 token transfers from blockchain to Odoo bank statement lines
- Incremental sync (only fetches new transfers since last block)
- Enrich transactions with Monerium counterparty data (name, IBAN, memo)
- Auto-reconcile bank statement lines with matching invoices
- Web UI for managing invoices, bills, and transactions
- Batch payments via Gnosis Safe

## Quick Start

```bash
# Install dependencies
bun install

# Copy and edit environment variables
cp .env.example .env.test   # for development/sandbox
cp .env.example .env         # for production

# Start dev server (sandbox mode, watches for changes)
bun dev

# Start production server
bun run server

# Run tests
bun test
```

The server runs at `http://localhost:8000`.

## Environment Variables

Only `ENV` is required to start the server. Everything else is optional or configurable via the browser UI.

| Variable | Required | Description |
|---|---|---|
| `ENV` | No | `production` or `sandbox` (default: `sandbox`). Controls which blockchain and Monerium environment to use. |
| `MONERIUM_CLIENT_ID` | For sync | Monerium API client ID for SEPA metadata enrichment. |
| `MONERIUM_CLIENT_SECRET` | For sync | Monerium API client secret. |
| `PRIVATE_KEY_ENCRYPTED` | For payments | Encrypted private key for server-side signing. See [Security](#security). |
| `ODOO_URL` | No | Odoo instance URL. Falls back to browser localStorage. |
| `ODOO_DATABASE` | No | Odoo database name. Falls back to browser localStorage. |
| `ODOO_USERNAME` | No | Odoo username. Falls back to browser localStorage. |
| `ODOO_PASSWORD` | No | Odoo password. Falls back to browser localStorage. |
| `ETHEREUM_ETHERSCAN_API_KEY` | No | Only needed for Etherscan v2 API. Blockscout (default for Gnosis/Chiado) doesn't require it. |
| `SAFE_ADDRESS` | For payments | Gnosis Safe contract address. |
| `SAFE_RPC_URL` | No | RPC endpoint override (defaults to public Gnosis/Chiado RPC). |

**Odoo credentials** can be provided three ways (in order of precedence):
1. Query parameters on API requests
2. Environment variables
3. Browser localStorage (set via the Settings page in the UI)

See `.env.example` for a documented template.

## Docker

```bash
# Build
docker build -t odoo-web3 .

# Run
docker run -d --name odoo-web3 -p 8000:8000 --env-file .env odoo-web3

# Check logs
docker logs -f odoo-web3
```

See [docs/deploy.md](docs/deploy.md) for Coolify deployment instructions.

## How It Works

See [docs/odoo/sync.md](docs/odoo/sync.md) for a detailed technical guide on the sync pipeline (blockchain sync, Monerium enrichment, invoice reconciliation).

### Architecture

```
public/js/          # React frontend (JSX, transpiled server-side via SWC)
src/
  lib/
    odoo.ts         # Odoo JSON-RPC client (sync, enrichment, reconciliation)
    etherscan.ts    # Blockchain explorer API client (Etherscan/Blockscout)
    monerium.ts     # Monerium API client
    safe.ts         # Gnosis Safe transaction signing
    cache.ts        # File-based cache for API responses
  server/
    index.ts        # HTTP server + static file serving
    api/
      odoo/         # Odoo API endpoints (invoices, sync, reconcile, etc.)
      monerium/     # Monerium API endpoints (orders, transfers, etc.)
      opencollective/ # Open Collective API proxy
tests/              # Bun test suite (uses sandbox environment)
```

## Testing

```bash
# Run all tests (uses .env.test / sandbox environment)
bun test

# Run a specific test
bun test tests/get-invoices.test.ts
```

## Security

### Private key (encrypted at rest)

The private key is **never stored in plaintext**. It is encrypted at rest using AES-256-GCM with a passphrase-derived key (PBKDF2, 100k iterations), and only decrypted into memory when an admin submits the passphrase after each server start.

```bash
# 1. Encrypt your private key (interactive prompt)
bun run scripts/encrypt-key.ts
# Outputs: base64salt:base64iv:base64ciphertext:base64tag

# 2. Set the encrypted value as an env var
PRIVATE_KEY_ENCRYPTED=<output from step 1>

# 3. Start the server — it starts in "locked" mode
bun run server
# 🔒 Signing: PRIVATE_KEY_ENCRYPTED configured — unlock required via /api/unlock

# 4. Unlock by submitting the passphrase over HTTPS
curl -X POST https://yourapp.com/api/unlock \
  -H 'Content-Type: application/json' \
  -d '{"passphrase": "your-passphrase"}'

# 5. On process restart, the key is wiped from memory — unlock again
```

**Two signing modes**:
1. **WalletConnect** -- no server key at all, browser wallet signs each transaction
2. **Encrypted key** (`PRIVATE_KEY_ENCRYPTED`) -- encrypted at rest, decrypted on demand after passphrase unlock, wiped on restart

API endpoints:
- `GET /api/unlock` -- check lock status (`{ locked, needsUnlock }`)
- `POST /api/unlock` -- submit `{ "passphrase": "..." }` to decrypt the key into memory
- `POST /api/lock` -- wipe the decrypted key from memory

When locked, signing endpoints return HTTP 423.

The key locks itself again `KEY_AUTO_LOCK_MINUTES` (default 15) after the passphrase was entered. After 5 wrong passphrases in a row, further attempts are refused for a growing delay (1 to 15 minutes).

### Payment safeguards

The browser cannot choose what gets paid. `POST /api/monerium/order` (and `POST /api/monerium/safe-message`, which signs with the server key) take a **reference to an Odoo record** and nothing else that matters:

```json
{
  "payable": { "type": "invoice", "id": 123 },
  "accountAddress": "0x..."
}
```

The server then, on every request:

1. **Reads the bill from Odoo with the server's own account** (`ODOO_URL`, `ODOO_DATABASE`, `ODOO_USERNAME`, `ODOO_PASSWORD`; never a URL or login sent by the browser) and takes the amount, IBAN and recipient from it.
2. **Pays approved records only.** A vendor bill must be posted, unpaid or partially paid, in EUR, with a valid IBAN on the bill; the amount is the open balance. An employee expense must be approved, paid by the employee, with a bank account on the employee. Anything else is refused: drafts, paid bills, customer invoices, contacts, refunds, free-form or CSV payments.
3. **Records who asked, as far as it can tell.** The app has no login of its own, so the audit log carries the user name the proxy authenticated (basic-auth user, `X-Forwarded-User` or `Remote-User`) plus the IP address. With one shared proxy password, that name is the same for everyone.
4. **Refuses a second payment of the same bill** for `PAYMENT_REPEAT_BLOCK_DAYS` (default 30) unless Monerium rejected the first order. Odoo only shows a bill as paid once the bank line is reconciled.
5. **Enforces a spending cap**: `PAYMENT_DAILY_LIMIT_EUR` (default 5000) per rolling 24 hours.
6. **Asks for the passphrase again** with any single payment above `PAYMENT_PASSPHRASE_THRESHOLD_EUR` (default 1000) signed by the server key.
7. **Writes an audit line** for every attempt, placed order and refusal to `$DATA_DIR/payments.jsonl` and to stdout (`[payment-audit] {...}`): who (proxy user), which bill, amount, IBAN, account, IP address, `X-Forwarded-For`, Monerium order id. If the line cannot be written, the payment is not made.

`DATA_DIR` (default `data/`) must be on a persistent volume: the cap and the double-payment check are computed from that file.

Other measures:

- The Monerium access token is obtained and used on the server only; no endpoint returns it (`/api/monerium/authenticate` is gone). The Monerium environment is fixed by `ENV`, not chosen per request.
- The server key only ever signs `Send EUR <amount due> to <IBAN in Odoo> at <time>` for a bill it has just verified.
- No cross-origin access: the API sends no CORS grant and refuses state-changing requests whose `Origin` is another site (`ALLOWED_ORIGINS` adds exceptions).
- Every API call is logged (`[access] time ip fwd=<X-Forwarded-For> method path status`), without the query string.

These checks limit what a person with access to the app can do. They do not replace putting the app behind authentication, and they are strongest combined with a Safe that requires 2 or more owner signatures: the server key then only proposes payments.

### Odoo credentials in localStorage

Odoo credentials entered via the Settings page are stored in the browser's `localStorage`. This means:
- They persist across sessions (convenient for a self-hosted internal tool)
- They are readable by any JavaScript running on the same origin

This is acceptable because the app serves no third-party scripts (no analytics, ads, or CDN dependencies), so there is no XSS vector. If you're embedding this in a context with untrusted scripts, consider moving Odoo credentials to server-side env vars instead.

## License

MIT
