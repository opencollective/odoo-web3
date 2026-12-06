import { handleAuthenticateRequest } from "./api/odoo/authenticate.ts";
import { handlePdfProxyRequest } from "./api/odoo/pdf.ts";
import { handleInvoicesRequest } from "./api/odoo/invoices.ts";
import { handleInvoiceDetailsRequest } from "./api/odoo/invoice-details.ts";
import { handleTransactionsRequest } from "./api/odoo/transactions.ts";
import { handleEmployeesRequest } from "./api/odoo/employees.ts";
import { handleContactsRequest } from "./api/odoo/contacts.ts";
import { handleJournalsRequest } from "./api/odoo/journals.ts";
import { handleMatchingInvoicesRequest, handleReconcileRequest } from "./api/odoo/reconcile.ts";
import { handleExpenseSyncRequest } from "./api/odoo/expense-sync.ts";
import { handleExpensesRequest as handleOdooExpensesRequest } from "./api/odoo/expenses.ts";
import { handleOdooAttachmentRequest } from "./api/odoo/attachment.ts";
import { handleMoneriumTokenExchange } from "./api/monerium/token.ts";
import { handleMoneriumConfigRequest } from "./api/monerium/config.ts";
import { handleMoneriumAddressesRequest } from "./api/monerium/addresses.ts";
import { handleMoneriumOrderPlacement } from "./api/monerium/order.ts";
import { handleMoneriumOrdersRequest } from "./api/monerium/orders.ts";
import { handleMoneriumSignerAddressRequest } from "./api/monerium/signer-address.ts";
import { handleSafeMessagePropose, handleSafeMessageStatus } from "./api/monerium/safe-message.ts";
import { handleMoneriumCheckAddress } from "./api/monerium/check-address.ts";
import { handleTransfersRequest } from "./api/monerium/transfers.ts";
import { handleMoneriumTransactionsRequest } from "./api/monerium/transactions.ts";
import { handleExpensesRequest } from "./api/opencollective/expenses.ts";
import { handleMarkPaidRequest } from "./api/opencollective/markPaid.ts";
import { handleTestConnectionRequest } from "./api/opencollective/test.ts";
import { handleFileProxyRequest } from "./api/opencollective/file.ts";
import { handleCollectivesRequest } from "./api/opencollective/collectives.ts";
import { handleHostExpensesRequest } from "./api/opencollective/host-expenses.ts";
import { handleUnlockRequest, handleUnlockStatusRequest, handleLockRequest, handleVerifyPassphraseRequest } from "./api/unlock.ts";
import { needsUnlock } from "../lib/keystore.ts";
import { getPaymentLimits } from "../lib/payment-policy.ts";
import { transform } from "@swc/core";
import { corsHeaders } from "./api/shared.ts";
import { proxyUser, type RequestContext } from "./api/monerium/payable.ts";

const PORT = parseInt(process.env.PORT || "8000", 10);
const ENV = process.env.ENV === "production" ? "production" : "sandbox";


/**
 * The app is only ever used from its own pages. Refuse state-changing API calls
 * that a browser sends on behalf of another site (CSRF): such requests carry an
 * Origin header naming that other site. Non-browser clients send no Origin.
 * Extra trusted origins can be listed in ALLOWED_ORIGINS (comma-separated).
 */
function isCrossSiteRequest(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD") return false;
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const allowed = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) return false;
  try {
    const originHost = new URL(origin).host;
    const hosts = [
      req.headers.get("x-forwarded-host"),
      req.headers.get("host"),
      new URL(req.url).host,
    ];
    return !hosts.some((host) => host && host === originHost);
  } catch {
    return true;
  }
}

const addPublicEnvironmentVariables = (html: string) => {
  const PUBLIC_ENV_VARIABLES = ["ENV"];
  return PUBLIC_ENV_VARIABLES.reduce((acc, variable) => {
    const value = process.env[variable] || "";
    return acc.replace(`{{${variable}}}`, value);
  }, html);
};

async function handleRequest(
  req: Request,
  ctx: RequestContext
): Promise<Response> {
  const url = new URL(req.url);

  // No cross-origin access is offered, so preflights get no CORS grant.
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (url.pathname.startsWith("/api/") && isCrossSiteRequest(req)) {
    return new Response(
      JSON.stringify({ error: "Cross-site requests are not allowed" }),
      { status: 403, headers: corsHeaders }
    );
  }

  // Keystore unlock/lock endpoints
  if (url.pathname === "/api/unlock" && req.method === "GET") {
    return handleUnlockStatusRequest();
  }
  if (url.pathname === "/api/unlock" && req.method === "POST") {
    return handleUnlockRequest(req);
  }
  if (url.pathname === "/api/lock" && req.method === "POST") {
    return handleLockRequest(req);
  }
  if (url.pathname === "/api/unlock/verify" && req.method === "POST") {
    return handleVerifyPassphraseRequest(req);
  }

  // API endpoints
  if (url.pathname === "/api/odoo/invoices") {
    return handleInvoicesRequest(req);
  }

  // Match /api/odoo/invoices/:invoiceId (numeric ID)
  if (url.pathname.match(/^\/api\/odoo\/invoices\/\d+$/)) {
    return handleInvoiceDetailsRequest(req);
  }

  if (url.pathname === "/api/odoo/authenticate") {
    return handleAuthenticateRequest(req);
  }

  if (url.pathname === "/api/odoo/transactions") {
    return handleTransactionsRequest(req);
  }

  if (url.pathname === "/api/odoo/employees") {
    return handleEmployeesRequest(req);
  }

  if (url.pathname === "/api/odoo/contacts") {
    return handleContactsRequest(req);
  }

  if (url.pathname === "/api/odoo/journals") {
    return handleJournalsRequest(req);
  }

  if (url.pathname === "/api/odoo/expense-sync") {
    return handleExpenseSyncRequest(req);
  }

  if (url.pathname === "/api/odoo/expenses") {
    return handleOdooExpensesRequest(req);
  }

  if (url.pathname === "/api/odoo/attachment") {
    return handleOdooAttachmentRequest(req);
  }

  if (url.pathname === "/api/odoo/matching-invoices") {
    return handleMatchingInvoicesRequest(req);
  }

  if (url.pathname === "/api/odoo/reconcile") {
    return handleReconcileRequest(req);
  }

  if (url.pathname === "/api/pdf/view") {
    return handlePdfProxyRequest(req);
  }

  if (url.pathname === "/api/monerium/token") {
    return handleMoneriumTokenExchange(req);
  }

  if (url.pathname === "/api/monerium/config") {
    return handleMoneriumConfigRequest();
  }

  if (url.pathname === "/api/monerium/addresses") {
    return handleMoneriumAddressesRequest(req);
  }

  if (url.pathname === "/api/monerium/order") {
    return handleMoneriumOrderPlacement(req, ctx);
  }

  if (url.pathname === "/api/monerium/orders") {
    return handleMoneriumOrdersRequest(req);
  }

  if (url.pathname === "/api/monerium/check-address") {
    return handleMoneriumCheckAddress(req);
  }

  if (url.pathname === "/api/monerium/signer-address") {
    return handleMoneriumSignerAddressRequest();
  }

  // Safe multisig message: propose to the Safe Tx Service / poll for signatures
  if (url.pathname === "/api/monerium/safe-message") {
    return handleSafeMessagePropose(req, ctx);
  }

  if (url.pathname === "/api/monerium/safe-message/status") {
    return handleSafeMessageStatus(req);
  }

  if (url.pathname === "/api/monerium/transfers") {
    return handleTransfersRequest(req);
  }

  if (url.pathname === "/api/monerium/transactions") {
    return handleMoneriumTransactionsRequest(req);
  }

  // Open Collective API endpoints
  if (url.pathname === "/api/opencollective/expenses") {
    return handleExpensesRequest(req);
  }

  if (url.pathname === "/api/opencollective/mark-paid") {
    return handleMarkPaidRequest(req);
  }

  if (url.pathname === "/api/opencollective/test") {
    return handleTestConnectionRequest(req);
  }

  if (url.pathname === "/api/opencollective/file") {
    return handleFileProxyRequest(req);
  }

  if (url.pathname === "/api/opencollective/collectives") {
    return handleCollectivesRequest(req);
  }

  if (url.pathname === "/api/opencollective/host-expenses") {
    return handleHostExpensesRequest(req);
  }

  // Serve monerium.html for /monerium route
  if (url.pathname === "/monerium") {
    try {
      const html = await Bun.file("./public/monerium.html").text();
      return new Response(addPublicEnvironmentVariables(html), {
        headers: { "Content-Type": "text/html" },
      });
    } catch {
      return new Response("monerium.html not found", { status: 404 });
    }
  }

  // Serve index.html for root path and client-side routes
  if (
    url.pathname === "/" ||
    url.pathname === "/index.html" ||
    url.pathname === "/bills" ||
    url.pathname === "/collectives" ||
    url.pathname === "/contacts" ||
    url.pathname === "/expenses" ||
    url.pathname === "/expenses/import/opencollective" ||
    url.pathname === "/settings" ||
    url.pathname === "/monerium/pay" ||
    url.pathname === "/transactions" ||
    url.pathname.match(/^\/transactions\/0x[a-fA-F0-9]+$/) ||
    url.pathname.match(/^\/invoices\/\d+$/) ||
    url.pathname.match(/^\/\d{4}\/\d{1,2}$/) ||
    url.pathname.match(/^\/oc\/.+$/)
  ) {
    try {
      const html = await Bun.file("./public/index.html").text();
      return new Response(addPublicEnvironmentVariables(html), {
        headers: { "Content-Type": "text/html" },
      });
    } catch {
      return new Response("index.html not found", { status: 404 });
    }
  }

  // Serve JavaScript modules
  if (url.pathname.startsWith("/js/")) {
    console.log("Serving JavaScript module:", url.pathname);
    try {
      const filePath = `./public${url.pathname}`;

      // Inject environment variables into config.js
      if (url.pathname === "/js/config.js") {
        const file = await Bun.file(filePath).text();
        const configWithEnv = file
          .replace(
            '"{{ENV}}" || "sandbox"',
            `"${process.env.ENV || "sandbox"}"`
          )
          .replace(
            '"{{ODOO_DATABASE}}" || ""',
            `"${process.env.ODOO_DATABASE || ""}"`
          );
        return new Response(configWithEnv, {
          headers: { "Content-Type": "application/javascript" },
        });
      }

      // Transpile JSX files using SWC
      if (url.pathname.endsWith(".jsx")) {
        const file = await Bun.file(filePath).text();

        const result = await transform(file, {
          jsc: {
            parser: {
              syntax: "ecmascript",
              jsx: true,
            },
            transform: {
              react: {
                pragma: "React.createElement",
                pragmaFrag: "React.Fragment",
                throwIfNamespace: false,
                development: false,
                useBuiltins: false,
              },
            },
            target: "es2020",
          },
          module: {
            type: "es6",
          },
        });

        return new Response(result.code, {
          headers: { "Content-Type": "application/javascript" },
        });
      }

      // Serve regular JavaScript files
      return new Response(Bun.file(filePath), {
        headers: { "Content-Type": "application/javascript" },
      });
    } catch (error) {
      console.error("Error serving JavaScript module:", error);
      return new Response("File not found", { status: 404 });
    }
  }

  // Serve static files from public directory
  if (url.pathname.startsWith("/public/")) {
    try {
      const filePath = `.${url.pathname}`;
      const bunFile = Bun.file(filePath);
      const contentType = url.pathname.endsWith(".css")
        ? "text/css"
        : url.pathname.endsWith(".js")
        ? "application/javascript"
        : "text/plain";
      return new Response(bunFile, {
        headers: { "Content-Type": contentType },
      });
    } catch {
      return new Response("File not found", { status: 404 });
    }
  }

  return new Response("Not Found", { status: 404 });
}

// --- Startup checks ---
const warnings: string[] = [];
if (!process.env.MONERIUM_CLIENT_ID || !process.env.MONERIUM_CLIENT_SECRET) {
  warnings.push("MONERIUM_CLIENT_ID / MONERIUM_CLIENT_SECRET not set — Monerium features will be unavailable");
}
if (
  !process.env.ODOO_URL ||
  !process.env.ODOO_DATABASE ||
  !process.env.ODOO_USERNAME ||
  !process.env.ODOO_PASSWORD
) {
  warnings.push("ODOO_URL / ODOO_DATABASE / ODOO_USERNAME / ODOO_PASSWORD not all set — payments are disabled (bills cannot be verified)");
}
if (!process.env.PRIVATE_KEY_ENCRYPTED) {
  warnings.push("PRIVATE_KEY_ENCRYPTED not set — server-side signing unavailable, use WalletConnect instead");
}

console.log(
  `🚀 Server running at http://localhost:${PORT}/ in ${ENV} environment`
);
if (process.env.ODOO_URL || process.env.ODOO_DATABASE) {
  console.log(`📦 Odoo: ${process.env.ODOO_DATABASE || "?"} (${process.env.ODOO_URL || "?"})`);
}
if (needsUnlock()) {
  console.log("🔒 Signing: PRIVATE_KEY_ENCRYPTED configured — unlock required via /api/unlock");
} else {
  console.log("🔑 Signing: no encrypted key configured, use WalletConnect");
}
for (const w of warnings) {
  console.log(`⚠️  ${w}`);
}
console.log(`📋 API endpoints:`);
console.log(`   - /api/odoo/invoices - Fetch invoices from Odoo`);
console.log(`   - /api/odoo/expenses - Fetch expense reports from Odoo`);
console.log(`   - /api/odoo/invoices/:id - Fetch invoice details by ID`);
console.log(
  `   - /api/odoo/transactions - Fetch transactions from Odoo journal`
);
console.log(`   - /api/odoo/employees - Fetch employees with bank accounts`);
console.log(`   - /api/odoo/contacts - Fetch contacts with bank accounts`);
console.log(`   - /api/odoo/journals - List/create bank journals`);
console.log(`   - /api/odoo/reconcile - Reconcile a statement line with an invoice`);
console.log(`   - /api/odoo/matching-invoices - Find invoices matching an amount`);
console.log(`   - /api/odoo/authenticate - Get Odoo session_id`);
console.log(
  `   - /api/pdf/view - PDF proxy (CORS workaround, requires session_id)`
);
console.log(
  `   - /api/monerium/token - Exchange Monerium OAuth code for token`
);
console.log(`   - /api/monerium/config - Monerium client configuration`);
console.log(
  `   - /api/monerium/accounts - List Monerium accounts (GET with client secret, or POST with accessToken)`
);
console.log(
  `   - /api/monerium/order - Pay an approved Odoo bill or expense (amount and IBAN read from Odoo)`
);
console.log(`📄 Frontend routes:`);
console.log(`   - / - Homepage`);
console.log(`   - /bills - Odoo invoices list`);
console.log(`   - /collectives - Hosted collectives list`);
console.log(`   - /contacts - Odoo contacts list`);
console.log(`   - /expenses - All expenses across hosted collectives`);
console.log(`   - /settings - Settings page`);
console.log(`   - /invoices/:id - Invoice details view`);
console.log(`   - /:year/:month - Monthly invoices view`);
console.log(`   - /monerium - Monerium account view`);
console.log(`   - /oc/:slug - Open Collective expenses for a collective`);
console.log(`🔌 Open Collective API endpoints:`);
console.log(`   - /api/opencollective/collectives - Fetch hosted collectives`);
console.log(`   - /api/opencollective/expenses - Fetch expenses for a collective`);
console.log(`   - /api/opencollective/mark-paid - Mark an expense as paid`);
console.log(`   - /api/opencollective/test - Test API key connection`);
console.log(`   - /api/opencollective/host-expenses - Fetch expenses across all hosted collectives`);

{
  const limits = getPaymentLimits();
  console.log(
    `🛡️  Payment limits: daily cap ${
      limits.dailyLimitEur > 0 ? `€${limits.dailyLimitEur}` : "off"
    }, passphrase required above ${
      limits.passphraseThresholdEur > 0
        ? `€${limits.passphraseThresholdEur}`
        : "never"
    }, audit log in ${process.env.DATA_DIR || "data"}/payments.jsonl`
  );
}

Bun.serve({
  port: PORT,
  async fetch(req, server) {
    const started = Date.now();
    const ctx: RequestContext = {
      ip: server.requestIP(req)?.address,
      forwardedFor: req.headers.get("x-forwarded-for") || undefined,
      userAgent: req.headers.get("user-agent") || undefined,
      user: proxyUser(req.headers),
    };

    let response: Response;
    try {
      response = await handleRequest(req, ctx);
    } catch (error) {
      console.error("Unhandled request error:", error);
      response = new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: corsHeaders }
      );
    }

    // One line per API call, so there is a record of who called what. The query
    // string is left out on purpose: it can carry Odoo credentials.
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/api/")) {
      console.log(
        `[access] ${new Date().toISOString()} ${ctx.ip || "-"} fwd=${
          ctx.forwardedFor || "-"
        } user=${ctx.user || "-"} ${req.method} ${pathname} ${response.status} ${Date.now() - started}ms`
      );
    }
    return response;
  },
});
