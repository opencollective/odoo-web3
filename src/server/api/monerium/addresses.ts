import { type Address } from "viem";
import { corsHeaders } from "../shared.ts";
import {
  ENV,
  resolveMoneriumToken,
  getBalance,
  getSafeSignatories,
  getSafeThreshold,
} from "./utils.ts";

export async function handleMoneriumAddressesRequest(
  req: Request
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: corsHeaders,
    });
  }

  try {
    let callerToken: unknown = null;
    const environment: string = ENV;
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      callerToken = body?.accessToken;
    }

    // The server's own Monerium credentials always win; a token from the
    // browser is only used when the server has none (PKCE login).
    const accessToken = await resolveMoneriumToken(callerToken);
    if (!accessToken) {
      return new Response(
        JSON.stringify({
          error:
            "Monerium is not connected: configure MONERIUM_CLIENT_SECRET or provide accessToken",
        }),
        { status: 400, headers: corsHeaders }
      );
    }

    const env = environment === "production" ? "production" : ENV || "sandbox";
    const baseUrl =
      env === "production"
        ? "https://api.monerium.app"
        : "https://api.monerium.dev";

    const accountsResponse = await fetch(`${baseUrl}/addresses`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.monerium.api-v2+json",
      },
    });

    const data = await accountsResponse.json();

    if (!accountsResponse.ok) {
      return new Response(JSON.stringify(data), {
        status: accountsResponse.status,
        headers: corsHeaders,
      });
    }

    // Determine which chain to use based on environment
    // Production uses gnosis, sandbox/dev uses chiado
    const supportedChain = env === "production" ? "gnosis" : "chiado";

    const addresses = [];
    for (const address of data.addresses) {
      for (const chain of address.chains) {
        const addressAddr = address.address as Address;
        const chainName = chain as string;

        // Only process the supported chain for this environment
        // Skip ethereum and other unsupported chains
        if (chainName.toLowerCase() !== supportedChain) {
          console.log(
            `Skipping chain ${chainName} (not supported in ${env} environment, using ${supportedChain})`
          );
          continue;
        }

        const [balance, signatories, threshold] = await Promise.all([
          getBalance(addressAddr, chainName),
          getSafeSignatories(addressAddr, chainName),
          getSafeThreshold(addressAddr, chainName),
        ]);

        console.log(`Balance of ${addressAddr} on ${chainName}: ${balance}`);
        if (signatories) {
          console.log(
            `Signatories of ${addressAddr} on ${chainName}:`,
            signatories.length,
            `threshold: ${threshold}`
          );
        }

        addresses.push({
          address: addressAddr,
          chain: chainName,
          balance,
          signatories: signatories || undefined,
          threshold: threshold ?? undefined,
        });
      }
    }

    return new Response(JSON.stringify(addresses), {
      status: 200,
      headers: corsHeaders,
    });
  } catch (error) {
    return new Response(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
      {
        status: 500,
        headers: corsHeaders,
      }
    );
  }
}
