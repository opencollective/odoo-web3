# Deployment Guide - Coolify

## Prerequisites

- Coolify instance with Docker support
- Git repository hosted on GitHub

## Environment Variables

See [`.env.example`](../.env.example) for all available variables with descriptions.

`ENV=production` selects the production Monerium environment and Gnosis chain (defaults to `sandbox`). The four `ODOO_*` variables must be set for payments to work; see the payment safeguards in the [README](../README.md#payment-safeguards).

For Monerium enrichment during sync, set `MONERIUM_CLIENT_ID` and `MONERIUM_CLIENT_SECRET`.
For Safe batch payments, set `PRIVATE_KEY_ENCRYPTED` (see below) and `SAFE_ADDRESS`.

## Deployment Steps

### 1. Create Application in Coolify

1. Log in to Coolify
2. **New Resource** > **Application**
3. Select your Git provider and repository
4. Choose the `main` branch

### 2. Configure Build

Coolify auto-detects the Dockerfile. If not:

1. **Build** settings > **Build Pack** = `Dockerfile`
2. **Dockerfile Location** = `./Dockerfile`

### 3. Set Environment Variables

Add at minimum:

```env
ENV=production
```

Add Monerium credentials if using sync enrichment:

```env
MONERIUM_CLIENT_ID=your-client-id
MONERIUM_CLIENT_SECRET=your-client-secret
```

For server-side signing (batch payments), use an encrypted private key:

```bash
# Generate the encrypted value locally
bun run scripts/encrypt-key.ts
```

```env
PRIVATE_KEY_ENCRYPTED=base64salt:base64iv:base64ciphertext:base64tag
```

After deploy, visit the app and submit the passphrase to unlock. The decrypted key lives in memory only until the next restart.

`ODOO_URL`, `ODOO_DATABASE`, `ODOO_USERNAME` and `ODOO_PASSWORD` are required for payments: the server only pays bills it can verify itself in that Odoo instance.

```env
ODOO_URL=https://yourcompany.odoo.com
ODOO_DATABASE=your-database
ODOO_USERNAME=your-username
ODOO_PASSWORD=your-password
```

Payment limits (defaults shown) and the audit log location:

```env
PAYMENT_DAILY_LIMIT_EUR=5000
PAYMENT_PASSPHRASE_THRESHOLD_EUR=1000
KEY_AUTO_LOCK_MINUTES=15
DATA_DIR=/app/data
```

Mount a **persistent volume** at `DATA_DIR` (Coolify: **Storages** > add a volume for `/app/data`). The payment audit log `payments.jsonl` lives there, and the daily cap and double-payment check are computed from it. Without a volume they reset on every redeploy.

### 4. Configure Networking

- **Container Port**: 8000
- **Public Port**: 80 (or let Coolify auto-assign)

### 5. Configure Domain (Recommended)

1. Add your domain (e.g. `invoices.yourcompany.com`)
2. Enable HTTPS (Coolify provisions Let's Encrypt certificates automatically)

### 6. Deploy

Click **Deploy** and monitor the build logs.

## Testing Locally with Docker

```bash
# Build the image
docker build -t odoo-web3 .

# Run with your env file
docker run -d --name odoo-web3 -p 8000:8000 --env-file .env odoo-web3

# Verify it starts
docker logs -f odoo-web3
# Should show: "Server running at http://localhost:8000/ in production environment"

# Test
curl http://localhost:8000/

# Clean up
docker stop odoo-web3 && docker rm odoo-web3
```

## Updating

Push to your Git repository and click **Redeploy** in Coolify (or configure a webhook for automatic deploys).

## Troubleshooting

### Build fails with native binding errors

The Dockerfile uses `oven/bun:1-debian` which supports native modules like `@swc/core`. Do not use Alpine-based images.

### Application won't start

1. Check logs in Coolify
2. Ensure `ENV` is set if you want production mode
3. Verify port 8000 is mapped

### Odoo connection errors

1. Verify credentials (either in env vars or entered via the browser UI)
2. Check that the Odoo instance is reachable from the Coolify server

## Security

- The private key is **never stored in plaintext** -- `PRIVATE_KEY_ENCRYPTED` holds an AES-256-GCM encrypted blob, decrypted into memory only after passphrase submission
- Store `MONERIUM_CLIENT_SECRET` in Coolify's environment variables, never in Git
- Always enable HTTPS for production (the unlock passphrase is submitted over HTTPS)
- Put the app behind authentication at the proxy; the app has no login of its own. Give each person their own proxy user rather than one shared password: the app records that user name with every payment
- Keep the proxy's access logs on, and make sure it sets `X-Forwarded-For`: the app records it with every payment
- Prefer a Safe with a threshold of 2 or more, so the server key can only propose payments
- Odoo credentials entered in the browser stay in localStorage and are sent directly to API calls -- they are not stored server-side
