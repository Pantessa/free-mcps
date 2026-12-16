// Live probe of Base mainnet: `pnpm smoke`. Reads only; nothing is signed or
// sent. Run before a deploy is called done.
import { decodeFunctionData } from "viem";
import { BASE_REGISTRAR, CONTROLLER, CONTROLLER_ABI, REGISTRAR_ABI, RESOLVER, rpc } from "../lib/chain";
import { reads } from "../lib/reads";
import { builds } from "../lib/tx";

// A contract that holds ETH on Base and can take a refund: the dry run's sender.
const RICH = "0x4200000000000000000000000000000000000006" as const;
let failed = 0;
const say = (ok: boolean, what: string, extra?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${extra === undefined ? "" : " " + JSON.stringify(extra)}`);
};

async function main() {
  const client = rpc();
  const isController = await client.readContract({ address: BASE_REGISTRAR, abi: REGISTRAR_ABI, functionName: "controllers", args: [CONTROLLER] });
  say(isController === true, "the registrar authorises the pinned controller");
  for (const a of [CONTROLLER, RESOLVER, BASE_REGISTRAR]) say(((await client.getCode({ address: a })) ?? "0x").length > 2, `code at ${a}`);

  const free = `pantessa-smoke-${Date.now() % 100000}`;
  const c = await reads.check({ name: free });
  say(c.ok && (c.data as { available: boolean }).available, "check: a made-up name is free", c.data);
  const taken = await reads.check({ name: "jesse" });
  say(taken.ok && !(taken.data as { available: boolean }).available, "check: jesse is taken", taken.data);
  const l = await reads.lookup({ name: "jesse.base.eth" });
  say(l.ok && !!(l.data as { address: string | null }).address, "lookup: jesse.base.eth has an address", l.data);
  if (l.ok) {
    const p = await reads.primaryName({ address: (l.data as { address: `0x${string}` }).address });
    say(p.ok, "primary_name answers", p.data);
  }

  for (const primary of [true, false]) {
    const b = await builds.register({ user: RICH, name: free, primary });
    say(b.ok, `build_register passes the dry run on Base (primary ${primary})`, b.ok ? undefined : b.data);
    if (!b.ok) continue;
    const step = (b.data as { steps: { tx: { to: string; data: `0x${string}`; value: string } }[] }).steps[0];
    const decoded = decodeFunctionData({ abi: CONTROLLER_ABI, data: step.tx.data });
    if (decoded.functionName !== "register") throw new Error("not a register call");
    const req = decoded.args[0];
    say(step.tx.to === CONTROLLER.toLowerCase() && req.name === free && req.owner.toLowerCase() === RICH && req.resolver === RESOLVER && req.data.length === 3 && req.reverseRecord === primary, "the bytes decode to what was asked", { value: step.tx.value, bytes: (step.tx.data.length - 2) / 2 });
  }
  if (failed) process.exit(1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
