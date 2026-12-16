// Live reads of Basenames on Base. Public state only.
import { formatEther, zeroAddress } from "viem";
import { BASE_REGISTRAR, CONTROLLER, CONTROLLER_ABI, LEGACY_RESOLVER, REGISTRAR_ABI, REGISTRY, REGISTRY_ABI, RESOLVER_ABI, readRetry, rpc } from "./chain";
import { MAX_YEARS, durationOf, nodeOf, readLabel, reverseNodeOf, tokenIdOf } from "./names";

export type Result = { ok: true; status: 200; data: unknown } | { ok: false; status: number; data: string };
export const fail = (status: number, message: string): Result => ({ ok: false, status, data: message });
const ok = (data: unknown): Result => ({ ok: true, status: 200, data });
const rpcFail = (e: unknown) => fail(502, `RPC read failed: ${e instanceof Error ? e.message : String(e)}`);

export const yearsOk = (years: number) => Number.isInteger(years) && years >= 1 && years <= MAX_YEARS;

/** Is the label free, and what does it cost for `years`? Shared by `check` and the builder. */
export async function quote(label: string, years: number): Promise<{ available: boolean; priceWei: bigint }> {
  const client = rpc();
  const [available, priceWei] = await Promise.all([
    readRetry(() => client.readContract({ address: CONTROLLER, abi: CONTROLLER_ABI, functionName: "available", args: [label] })),
    readRetry(() => client.readContract({ address: CONTROLLER, abi: CONTROLLER_ABI, functionName: "registerPrice", args: [label, durationOf(years)] })),
  ]);
  return { available, priceWei };
}

/** Who holds a taken name and until when. Nulls when the registrar will not say (expired). */
async function holder(label: string): Promise<{ owner: string | null; expires: string | null }> {
  const client = rpc();
  const id = tokenIdOf(label);
  const [owner, expires] = await Promise.all([
    readRetry(() => client.readContract({ address: BASE_REGISTRAR, abi: REGISTRAR_ABI, functionName: "ownerOf", args: [id] })).catch(() => null),
    readRetry(() => client.readContract({ address: BASE_REGISTRAR, abi: REGISTRAR_ABI, functionName: "nameExpires", args: [id] })).catch(() => null),
  ]);
  return { owner, expires: expires && expires > 0n ? new Date(Number(expires) * 1000).toISOString() : null };
}

/** A few plain variants of a taken label, to offer instead. */
export function variantsOf(label: string): string[] {
  const out = [`${label}1`, `${label}-eth`, `${label}-base`, `the${label}`, `${label}xyz`, `its${label}`];
  return out.filter((v) => readLabel(v).ok);
}

export const reads = {
  async check(args: { name: string; years?: number }): Promise<Result> {
    const read = readLabel(args.name);
    if (!read.ok) return ok({ name: args.name, valid: false, available: false, reason: read.reason });
    const years = args.years ?? 1;
    if (!yearsOk(years)) return fail(400, `years must be a whole number from 1 to ${MAX_YEARS}.`);
    try {
      const { available, priceWei } = await quote(read.label, years);
      const base = { name: read.fullName, label: read.label, valid: true, available, years, priceWei: priceWei.toString(), priceEth: formatEther(priceWei) };
      if (available) return ok({ ...base, next: "build_register builds the one transaction that registers it." });
      const [held, free] = await Promise.all([
        holder(read.label),
        Promise.all(variantsOf(read.label).map(async (v) => ((await quote(v, years).catch(() => null))?.available ? `${v}.base.eth` : null))),
      ]);
      return ok({ ...base, takenBy: held.owner, expires: held.expires, suggestions: free.filter(Boolean) });
    } catch (e) {
      return rpcFail(e);
    }
  },

  /** A name to its address, holder and expiry. */
  async lookup(args: { name: string }): Promise<Result> {
    const read = readLabel(args.name);
    if (!read.ok) return fail(400, read.reason);
    const client = rpc();
    try {
      const node = nodeOf(read.label);
      const resolver = await readRetry(() => client.readContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "resolver", args: [node] }));
      const held = await holder(read.label);
      if (resolver === zeroAddress || !held.owner) return fail(404, `${read.fullName} is not registered. \`check\` says whether it is free and what it costs.`);
      const address = await readRetry(() => client.readContract({ address: resolver, abi: RESOLVER_ABI, functionName: "addr", args: [node] })).catch(() => null);
      return ok({ name: read.fullName, address: address && address !== zeroAddress ? address : null, owner: held.owner, expires: held.expires, resolver });
    } catch (e) {
      return rpcFail(e);
    }
  },

  /** An address to its primary Base name, checked forwards (the name must point back at the address). */
  async primaryName(args: { address: `0x${string}` }): Promise<Result> {
    const client = rpc();
    try {
      const name = await readRetry(() => client.readContract({ address: LEGACY_RESOLVER, abi: RESOLVER_ABI, functionName: "name", args: [reverseNodeOf(args.address)] }));
      const read = name ? readLabel(name) : null;
      if (!name || !read || !read.ok || read.fullName !== name) return ok({ address: args.address, name: null, note: name ? "The address has a primary name this service does not print (not a plain label)." : "No primary Base name is set for this address." });
      const node = nodeOf(read.label);
      const resolver = await readRetry(() => client.readContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "resolver", args: [node] }));
      const forward = resolver === zeroAddress ? null : await readRetry(() => client.readContract({ address: resolver, abi: RESOLVER_ABI, functionName: "addr", args: [node] })).catch(() => null);
      if (!forward || forward.toLowerCase() !== args.address.toLowerCase()) return ok({ address: args.address, name: null, note: `The address claims ${name}, but that name does not point back at it, so it is not shown.` });
      return ok({ address: args.address, name });
    } catch (e) {
      return rpcFail(e);
    }
  },
};
