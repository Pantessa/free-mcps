// A tiny fake viem PublicClient for tests: dispatches readContract calls by
// functionName and getBalance by address. `call` (the dry run) answers from
// `state.dryRun`. Install with setRpcForTests(fakeClient(...)).

type ReadCall = { address: string; functionName: string; args?: readonly unknown[] };

export interface FakeChainState {
  balances?: Record<string, bigint>;
  reads: Record<string, unknown | ((call: ReadCall) => unknown)>;
  /** Thrown by the dry run when set. */
  dryRunError?: Error;
}

export function fakeClient(state: FakeChainState) {
  return {
    calls: [] as ReadCall[],
    dryRuns: [] as unknown[],
    async getBalance({ address }: { address: string }) {
      return state.balances?.[address.toLowerCase()] ?? 0n;
    },
    async readContract(call: ReadCall) {
      this.calls.push(call);
      const handler = state.reads[call.functionName];
      if (handler === undefined) throw new Error(`fake-rpc: no handler for ${call.functionName}`);
      return typeof handler === "function" ? (handler as (c: ReadCall) => unknown)(call) : handler;
    },
    async call(args: unknown) {
      this.dryRuns.push(args);
      if (state.dryRunError) throw state.dryRunError;
      return { data: "0x" };
    },
  };
}
