// ─────────────────────────────────────────────────────────────────────────
//  Base-mainnet wiring for Basenames (name.base.eth): the deployment
//  addresses, a shared viem client, and the minimal ABIs this service calls.
//
//  Addresses: github.com/base/basenames README and base/web
//  `apps/web/src/addresses/usernames.ts` (both read 2026-12-16), and probed
//  live the same day: BaseRegistrar.controllers() answers TRUE for the
//  upgradeable controller below and FALSE for the first RegistrarController
//  (0x4cCb…19a5), which can no longer register a name. `pnpm smoke` probes
//  every address again before a deploy is called done.
// ─────────────────────────────────────────────────────────────────────────

import { createPublicClient, http } from "viem";
import { base } from "viem/chains";

export const CHAIN_ID = 8453;

/** UpgradeableRegistrarController (proxy): the one contract a registration is sent to. */
export const CONTROLLER = "0xa7d2607c6BD39Ae9521e514026CBB078405Ab322" as const;
/** UpgradeableL2Resolver (proxy): the resolver a new name is given, and where its records are written. */
export const RESOLVER = "0x426fA03fB86E510d0Dd9F70335Cf102a98b10875" as const;
/** The first L2Resolver: where the controller writes the reverse ("primary name") record. */
export const LEGACY_RESOLVER = "0xC6d566A56A1aFf6508b41f6c90ff131615583BCD" as const;
/** BaseRegistrar: the ERC-721 that owns every name; token id = labelhash. */
export const BASE_REGISTRAR = "0x03c4738Ee98aE44591e1A4A4F3CaB6641d95DD9a" as const;
/** The ENS-style registry on Base. */
export const REGISTRY = "0xB94704422c2a1E396835A571837Aa5AE53285a95" as const;

export const ROOT_NAME = "base.eth";
/** ENSIP-11 coin type for Base: 0x80000000 | 8453. */
export const BASE_COIN_TYPE = 2147492101n;
/** The controller's own floor and unit: a registration is whole years of 365 days. */
export const YEAR_SECONDS = 31_536_000n;

// Inferred type (not the exported PublicClient): the workspace hoists
// multiple viem copies whose nominal types don't unify.
let client: ReturnType<typeof makeClient> | null = null;

function makeClient() {
  return createPublicClient({
    chain: base,
    batch: { multicall: { wait: 16 } },
    transport: http(process.env.BASE_RPC_URL || "https://base-rpc.publicnode.com", { retryCount: 3, retryDelay: 300 }),
  });
}

/** Shared Base RPC client. BASE_RPC_URL overrides the public endpoint. */
export function rpc() {
  if (!client) client = makeClient();
  return client;
}

/** Test seam: replace or reset the shared client. */
export function setRpcForTests(fake: unknown | null) {
  client = fake as ReturnType<typeof makeClient> | null;
}

/** Retry a read when the free RPC rate-limits; a real revert is rethrown at once. */
export async function readRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : "";
      if (!/rate limit|429|RPC Request failed|timeout/i.test(msg)) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

// ── Minimal ABIs (only the functions we call) ───────────────────────────────

export const CONTROLLER_ABI = [
  {
    name: "register",
    type: "function",
    stateMutability: "payable",
    inputs: [
      {
        name: "request",
        type: "tuple",
        components: [
          { name: "name", type: "string" },
          { name: "owner", type: "address" },
          { name: "duration", type: "uint256" },
          { name: "resolver", type: "address" },
          { name: "data", type: "bytes[]" },
          { name: "reverseRecord", type: "bool" },
          { name: "coinTypes", type: "uint256[]" },
          { name: "signatureExpiry", type: "uint256" },
          { name: "signature", type: "bytes" },
        ],
      },
    ],
    outputs: [],
  },
  { name: "available", type: "function", stateMutability: "view", inputs: [{ name: "name", type: "string" }], outputs: [{ name: "", type: "bool" }] },
  { name: "registerPrice", type: "function", stateMutability: "view", inputs: [{ name: "name", type: "string" }, { name: "duration", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

export const RESOLVER_ABI = [
  { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ name: "node", type: "bytes32" }, { name: "a", type: "address" }], outputs: [] },
  { name: "setAddr", type: "function", stateMutability: "nonpayable", inputs: [{ name: "node", type: "bytes32" }, { name: "coinType", type: "uint256" }, { name: "a", type: "bytes" }], outputs: [] },
  { name: "setName", type: "function", stateMutability: "nonpayable", inputs: [{ name: "node", type: "bytes32" }, { name: "newName", type: "string" }], outputs: [] },
  { name: "addr", type: "function", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }], outputs: [{ name: "", type: "address" }] },
  { name: "name", type: "function", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }], outputs: [{ name: "", type: "string" }] },
] as const;

export const REGISTRAR_ABI = [
  { name: "controllers", type: "function", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  { name: "nameExpires", type: "function", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

export const REGISTRY_ABI = [
  { name: "resolver", type: "function", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }], outputs: [{ name: "", type: "address" }] },
] as const;
