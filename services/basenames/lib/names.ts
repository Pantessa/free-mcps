// Pure name handling and calldata for one registration. No network.
//
// The label rule is NARROWER than Base's on purpose. Base accepts anything
// ENS normalization accepts (accents, emoji, other scripts). This service
// builds only plain labels: a to z, 0 to 9, and single hyphens between
// them, 3 to 20 characters. A plain label has exactly one spelling, so the
// name a person reads is the name the bytes register (no look-alike
// letters), and a second, independent encoder (the iPhone app's) can
// rebuild the same bytes and compare.
import { encodeFunctionData, keccak256, namehash, toBytes, toHex } from "viem";
import { BASE_COIN_TYPE, CHAIN_ID, CONTROLLER, CONTROLLER_ABI, RESOLVER, RESOLVER_ABI, ROOT_NAME, YEAR_SECONDS } from "./chain";

export const MIN_LABEL = 3;
export const MAX_LABEL = 20;
export const MAX_YEARS = 10;
const LABEL_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type LabelResult = { ok: true; label: string; fullName: string } | { ok: false; reason: string };

/**
 * Read what a person typed ("Nate", "nate.base.eth", " nate.base ") as a
 * label. Uppercase ASCII is lowered and a trailing ".base.eth" / ".base" is
 * dropped; nothing else is changed or stripped.
 */
export function readLabel(input: string): LabelResult {
  let s = input.trim().toLowerCase();
  if (s.endsWith(`.${ROOT_NAME}`)) s = s.slice(0, -ROOT_NAME.length - 1);
  else if (s.endsWith(".base")) s = s.slice(0, -5);
  if (s.includes(".")) return { ok: false, reason: `"${input}" has a dot in it. A Base name is one word before .base.eth.` };
  if (s.length < MIN_LABEL) return { ok: false, reason: `A Base name needs at least ${MIN_LABEL} characters.` };
  if (s.length > MAX_LABEL) return { ok: false, reason: `A Base name here is at most ${MAX_LABEL} characters.` };
  if (!LABEL_RE.test(s)) {
    return { ok: false, reason: "Use only the letters a to z, the digits 0 to 9, and single hyphens between them. This service does not build names with accents, emoji or other scripts." };
  }
  return { ok: true, label: s, fullName: `${s}.${ROOT_NAME}` };
}

export const nodeOf = (label: string) => namehash(`${label}.${ROOT_NAME}`);
/** The BaseRegistrar token id of a label. */
export const tokenIdOf = (label: string) => BigInt(keccak256(toBytes(label)));
export const durationOf = (years: number) => BigInt(years) * YEAR_SECONDS;

/** The reverse node the controller writes a primary name under (legacy resolver). */
export function reverseNodeOf(address: `0x${string}`) {
  const baseReverse = namehash(`${BASE_COIN_TYPE.toString(16)}.reverse`);
  const addrHash = keccak256(toBytes(address.slice(2).toLowerCase()));
  return keccak256(`0x${baseReverse.slice(2)}${addrHash.slice(2)}` as `0x${string}`);
}

/**
 * The three resolver records a new name is given, in the order base.org
 * writes them: its address, its address on Base (ENSIP-11), its own name.
 */
export function recordsFor(label: string, owner: `0x${string}`): `0x${string}`[] {
  const node = nodeOf(label);
  return [
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddr", args: [node, owner] }),
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddr", args: [node, BASE_COIN_TYPE, owner.toLowerCase() as `0x${string}`] }),
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setName", args: [node, `${label}.${ROOT_NAME}`] }),
  ];
}

export interface RegisterShape {
  label: string;
  owner: `0x${string}`;
  years: number;
  /** Make it the wallet's primary name (the name shown for the address). */
  primary: boolean;
  priceWei: bigint;
}

/**
 * The ONE transaction: `register(request)` on the controller, carrying
 * exactly the price. No signature fields are filled: with `reverseRecord`
 * true and no signature the controller still writes the primary name the
 * first way (legacy reverse record) and skips the ENSIP-19 one, which needs
 * a second signature from the wallet. `owner` must be the sender: the
 * controller writes the reverse record for msg.sender.
 */
export function registerTx(shape: RegisterShape) {
  const owner = shape.owner.toLowerCase() as `0x${string}`;
  const data = encodeFunctionData({
    abi: CONTROLLER_ABI,
    functionName: "register",
    args: [
      {
        name: shape.label,
        owner,
        duration: durationOf(shape.years),
        resolver: RESOLVER,
        data: recordsFor(shape.label, owner),
        reverseRecord: shape.primary,
        coinTypes: [],
        signatureExpiry: 0n,
        signature: "0x",
      },
    ],
  });
  return { to: CONTROLLER.toLowerCase(), data, value: shape.priceWei.toString(), chainId: CHAIN_ID };
}

export const hex = toHex;
