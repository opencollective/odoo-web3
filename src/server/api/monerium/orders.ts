import { corsHeaders } from "../shared.ts";
import { ENV, resolveMoneriumToken } from "./utils.ts";

export async function handleMoneriumOrdersRequest(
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
    let profileId: string | null = null;
    let address: string | null = null;

    if (req.method === "POST") {
      const body = await req.json();
      callerToken = body.accessToken;
      profileId = body.profileId || null;
      address = body.address || null;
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

    // Build orders URL with optional filters
    const ordersUrl = new URL(`${baseUrl}/orders`);
    if (profileId) {
      ordersUrl.searchParams.set("profile", profileId);
    }
    if (address) {
      ordersUrl.searchParams.set("address", address);
    }

    const ordersResponse = await fetch(ordersUrl.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.monerium.api-v2+json",
      },
    });

    const data = await ordersResponse.json();

    if (!ordersResponse.ok) {
      return new Response(JSON.stringify(data), {
        status: ordersResponse.status,
        headers: corsHeaders,
      });
    }

    // Return orders array (Monerium API returns { orders: [...] } or just an array)
    const orders = Array.isArray(data) ? data : data.orders || [];

    return new Response(JSON.stringify({ orders }), {
      status: 200,
      headers: corsHeaders,
    });
  } catch (error) {
    console.error("Orders fetch error:", error);
    return new Response(
      JSON.stringify({
        error: "Failed to fetch Monerium orders",
        details: error instanceof Error ? error.message : String(error),
      }),
      { status: 500, headers: corsHeaders }
    );
  }
}

