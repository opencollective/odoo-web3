import { createPublicClient, http, type Address } from "viem";
import { gnosis, gnosisChiado } from "viem/chains";
import { formatTokenAmount } from "../../../lib/blockchain.ts";

export const MONERIUM_CLIENT_ID = process.env.MONERIUM_CLIENT_ID || "";
export const MONERIUM_CLIENT_SECRET =
  process.env.MONERIUM_CLIENT_SECRET || "";
export const ENV =
  process.env.ENV === "production" ? "production" : "sandbox";

export function normalizeIban(iban: string): string {
  return iban.toUpperCase().replace(/\s/g, "");
}

export function moneriumBaseUrl(): string {
  return ENV === "production"
    ? "https://api.monerium.app"
    : "https://api.monerium.dev";
}

let cachedToken: { token: string; expiresAt: number } | null = null;

/**
 * Access token for the server's own Monerium account (client credentials).
 * It is obtained and used on the server only and must never be sent to a browser.
 * Returns null when MONERIUM_CLIENT_SECRET is not configured.
 */
export async function getServerMoneriumToken(): Promise<string | null> {
  if (!MONERIUM_CLIENT_ID || !MONERIUM_CLIENT_SECRET) return null;
  if (cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }

  const response = await fetch(`${moneriumBaseUrl()}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: MONERIUM_CLIENT_ID,
      client_secret: MONERIUM_CLIENT_SECRET,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(
      `Monerium authentication failed: ${data.error || response.statusText}`
    );
  }

  const lifetimeMs = (Number(data.expires_in) || 300) * 1000;
  cachedToken = {
    token: data.access_token,
    // Renew a minute early so a token never expires mid-request.
    expiresAt: Date.now() + Math.max(lifetimeMs - 60_000, 0),
  };
  return cachedToken.token;
}

/**
 * The Monerium token to act with. When the server has its own credentials they
 * always win and anything sent by the browser is ignored; otherwise the caller
 * must bring the token from their own Monerium login (PKCE flow).
 */
export async function resolveMoneriumToken(
  callerToken: unknown
): Promise<string | null> {
  const serverToken = await getServerMoneriumToken();
  if (serverToken) return serverToken;
  return typeof callerToken === "string" && callerToken ? callerToken : null;
}

const ERC20_BALANCE_ABI = [
  {
    constant: true,
    inputs: [{ name: "_owner", type: "address" }],
    name: "balanceOf",
    outputs: [{ name: "balance", type: "uint256" }],
    type: "function",
  },
] as const;

const EURE_TOKEN_ADDRESSES: Record<string, Address> = {
  gnosis: "0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430" as Address,
  chiado: "0x7a47605930002CC2Cd2c3c408D1F33fc2a18aB71" as Address,
  ethereum: "0x39b8B6385416f4cA36a20319F70D28621895279D" as Address,
  polygon: "0xE0aEa583266584DafBB3f9C3211d5588c73fEa8d" as Address,
  arbitrum: "0x0c06cCF38114ddfc35e07427B9424adcca9F44F8" as Address,
  sepolia: "0x67b34b93ac295c985e856E5B8A20D83026b580Eb" as Address,
  arbitrumSepolia: "0xFdEed5cE7E281B4e0F163B70eBe2Cf0B10803b7B" as Address,
};

const SAFE_ABI = [
  {
    constant: true,
    inputs: [],
    name: "getOwners",
    outputs: [{ name: "", type: "address[]" }],
    type: "function",
  },
  {
    constant: true,
    inputs: [],
    name: "getThreshold",
    outputs: [{ name: "", type: "uint256" }],
    type: "function",
  },
] as const;

const chainMap: Record<string, typeof gnosis | typeof gnosisChiado> = {
  gnosis: gnosis,
  chiado: gnosisChiado,
};

export async function getBalance(
  address: Address,
  chain: string
): Promise<string> {
  console.log(`Getting balance of ${address} on ${chain}`);
  const viemChain = chainMap[chain.toLowerCase()];
  if (!viemChain) {
    throw new Error(
      `Unsupported chain: ${chain}. Supported chains: gnosis, chiado`
    );
  }

  const eureAddress = EURE_TOKEN_ADDRESSES[chain.toLowerCase()];
  if (!eureAddress) {
    throw new Error(`EURe token address not configured for chain: ${chain}`);
  }

  const client = createPublicClient({
    chain: viemChain,
    transport: http(),
  });

  const balance = (await client.readContract({
    address: eureAddress,
    abi: ERC20_BALANCE_ABI,
    functionName: "balanceOf",
    args: [address],
  })) as bigint;

  const formattedBalance = formatTokenAmount(balance, 18).toFixed(2);

  return formattedBalance;
}

export async function getSafeSignatories(
  address: Address,
  chain: string
): Promise<Address[] | null> {
  const viemChain = chainMap[chain.toLowerCase()];
  if (!viemChain) {
    return null;
  }

  const client = createPublicClient({
    chain: viemChain,
    transport: http(),
  });

  try {
    const owners = (await client.readContract({
      address: address,
      abi: SAFE_ABI,
      functionName: "getOwners",
    })) as Address[];

    return Array.isArray(owners) ? owners : null;
  } catch (error) {
    // If the contract doesn't have getOwners or is not a Safe, return null
    console.log(
      `Address ${address} on ${chain} is not a Safe contract or getOwners failed:`,
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}

/**
 * Read a Safe's signature threshold (number of owners required to sign).
 * Returns null when the address is not a Safe.
 */
export async function getSafeThreshold(
  address: Address,
  chain: string
): Promise<number | null> {
  const viemChain = chainMap[chain.toLowerCase()];
  if (!viemChain) {
    return null;
  }

  const client = createPublicClient({
    chain: viemChain,
    transport: http(),
  });

  try {
    const threshold = (await client.readContract({
      address: address,
      abi: SAFE_ABI,
      functionName: "getThreshold",
    })) as bigint;

    return Number(threshold);
  } catch {
    return null;
  }
}
