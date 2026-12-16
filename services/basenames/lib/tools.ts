import { z } from "zod";
import type { createMcpHandler } from "mcp-handler";
import { reads, type Result } from "./reads";
import { builds } from "./tx";

function present(result: Result) {
  if (!result.ok) return { content: [{ type: "text" as const, text: result.data }], isError: true };
  return { content: [{ type: "text" as const, text: JSON.stringify(result.data) }] };
}

type Server = Parameters<Parameters<typeof createMcpHandler>[0]>[0];

const userArg = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/)
  .describe("EVM address (0x…). For the CONNECTED USER, pass their wallet address ($USER_ADDRESS).");
const nameArg = z.string().min(1).max(64).describe('The name, with or without the ending: "nate" or "nate.base.eth".');
const yearsArg = z.number().int().min(1).max(10).optional().describe("Whole years to register for (default 1, at most 10).");
const asUser = (s: string) => s as `0x${string}`;

export const TOOLS = [
  { name: "check", description: "Is a Base name free, and what does it cost? Returns validity, availability, the live price in ETH, and free names close to a taken one." },
  { name: "lookup", description: "A Base name to the address it points at, who holds it and when it expires." },
  { name: "primary_name", description: "An address to its primary Base name, shown only when the name points back at the address." },
  { name: "build_register", description: "Prepare the ONE unsigned transaction that registers a Base name for the user's wallet and (by default) makes it the wallet's name." },
] as const;

/** Register the Basenames tool surface. */
export function registerBasenamesTools(server: Server): void {
  server.registerTool(
    "check",
    {
      title: "Check a Base Name",
      description:
        "Is name.base.eth free, and what does it cost? Reads Base live: whether the name is valid here (a to z, 0 to 9, single hyphens, 3 to 20 characters), whether it is available, and the price in ETH for the years asked. For a taken name: who holds it, when it expires, and a few free names close to it. Answers 'is nate.base.eth available?' / 'how much is a base name?'.",
      inputSchema: { name: nameArg, years: yearsArg },
    },
    async ({ name, years }) => present(await reads.check({ name, years })),
  );

  server.registerTool(
    "lookup",
    {
      title: "Look Up a Base Name",
      description: "Resolve name.base.eth on Base: the address it points at, the wallet that holds it, and its expiry. Answers 'who is nate.base.eth?' / 'when does my base name expire?'.",
      inputSchema: { name: nameArg },
    },
    async ({ name }) => present(await reads.lookup({ name })),
  );

  server.registerTool(
    "primary_name",
    {
      title: "Primary Base Name of an Address",
      description: "The Base name an address shows as its own, read from Base and checked forwards: a name is returned only when it points back at the same address. Answers 'what is my base name?' / 'does this wallet have a base name?'.",
      inputSchema: { address: userArg },
    },
    async ({ address }) => present(await reads.primaryName({ address: asUser(address) })),
  );

  server.registerTool(
    "build_register",
    {
      title: "Build: Register a Base Name",
      description:
        "Prepare the ONE UNSIGNED transaction that registers name.base.eth on Base for the user's wallet: no commit step, no approval. It points the name at the wallet and, unless primary:false, makes it the wallet's own name. Availability, the live price and the wallet's ETH on Base are checked before building, and the transaction is dry-run on Base. It carries exactly the price in ETH. The user signs with their own wallet; this service never signs. The name always goes to the wallet that sends the transaction.",
      inputSchema: {
        user: userArg.describe("The wallet that pays, sends the transaction and owns the name: $USER_ADDRESS for the connected user."),
        name: nameArg,
        years: yearsArg,
        primary: z.boolean().optional().describe("Make it the wallet's primary name (default true)."),
      },
    },
    async ({ user, name, years, primary }) => present(await builds.register({ user: asUser(user), name, years, primary })),
  );
}
