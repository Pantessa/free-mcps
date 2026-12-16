// Construction-only: the ONE unsigned transaction that registers a Base
// name. Encoded locally (lib/names.ts) from the pinned ABI, after live reads
// say the name is free, what it costs, and that the wallet can pay; then
// dry-run against Base from the wallet's own address. Returned as the same
// {action:'send_transaction', tx:{…}} step the sibling services use. Nothing
// here ever signs or submits.
import { formatEther } from "viem";
import { CHAIN_ID, CONTROLLER, RESOLVER, readRetry, rpc } from "./chain";
import { MAX_YEARS, durationOf, readLabel, registerTx } from "./names";
import { fail, quote, yearsOk, type Result } from "./reads";

/** ETH kept back for the network fee on Base: the floor the sibling builders use. */
export const GAS_RESERVE_WEI = 200_000_000_000_000n; // 0.0002 ETH

export const builds = {
  async register(args: { user: `0x${string}`; name: string; years?: number; primary?: boolean }): Promise<Result> {
    const read = readLabel(args.name);
    if (!read.ok) return fail(400, `${read.reason} Nothing was built.`);
    const years = args.years ?? 1;
    if (!yearsOk(years)) return fail(400, `years must be a whole number from 1 to ${MAX_YEARS}. Nothing was built.`);
    const primary = args.primary ?? true;
    const client = rpc();
    try {
      const [{ available, priceWei }, balance] = await Promise.all([quote(read.label, years), readRetry(() => client.getBalance({ address: args.user }))]);
      if (!available) return fail(409, `${read.fullName} is taken. Nothing was built. \`check\` lists free names close to it.`);
      if (priceWei <= 0n) return fail(502, "Base answered a price of zero for this name, which this service does not trust. Nothing was built.");
      if (balance < priceWei + GAS_RESERVE_WEI) {
        return fail(400, `${read.fullName} costs ${formatEther(priceWei)} ETH for ${years} year${years > 1 ? "s" : ""}, plus a little for the network fee. The wallet holds ${formatEther(balance)} ETH on Base. Nothing was built.`);
      }
      const tx = registerTx({ label: read.label, owner: args.user, years, primary, priceWei });
      try {
        await client.call({ account: args.user, to: CONTROLLER, data: tx.data as `0x${string}`, value: priceWei });
      } catch (e) {
        return fail(409, `The registration did not pass a dry run on Base, so nothing was built: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      }
      return {
        ok: true,
        status: 200,
        data: {
          operation: "register",
          name: read.fullName,
          years,
          primary,
          priceWei: priceWei.toString(),
          priceEth: formatEther(priceWei),
          // What the bytes say, field by field, for a wallet or a second
          // encoder that wants to rebuild them and compare.
          request: { controller: CONTROLLER.toLowerCase(), label: read.label, owner: args.user.toLowerCase(), durationSeconds: durationOf(years).toString(), resolver: RESOLVER.toLowerCase(), records: ["addr", "addr on Base", "name"], reverseRecord: primary, signature: "none" },
          steps: [
            {
              action: "send_transaction" as const,
              label: "register",
              summary: `Register ${read.fullName} for ${years} year${years > 1 ? "s" : ""} for ${formatEther(priceWei)} ETH${primary ? ", and make it this wallet's name" : ""}`,
              tx: { ...tx, chainId: CHAIN_ID },
            },
          ],
          submit_with: "One UNSIGNED transaction for the USER's wallet (eth_sendTransaction), sent FROM the same address passed as `user`. This service never signs. After it confirms, `lookup` shows the name pointing at the wallet.",
          note: "The price is read from Base at build time and the transaction carries exactly that. Build again if it is not sent within a few minutes. Paid in ETH on Base; the name is an NFT the wallet owns and renews.",
        },
      };
    } catch (e) {
      return fail(502, `RPC read failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  },
};
