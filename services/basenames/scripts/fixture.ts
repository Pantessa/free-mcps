// Writes tests/fixtures/register.json: the exact bytes for fixed inputs.
// The unit tests pin them, and a second encoder (the iPhone app's) is
// checked against the same file. Run only when the builder changes on purpose.
import { writeFileSync } from "node:fs";
import { registerTx } from "../lib/names";

const owner = "0x1111111111111111111111111111111111111111" as const;
const cases = [
  { label: "nate", years: 1, primary: true, priceWei: "9990881717616000" },
  { label: "nate", years: 1, primary: false, priceWei: "9990881717616000" },
  { label: "abc", years: 3, primary: true, priceWei: "299726451906912000" },
  { label: "a-long-name-of-20chr", years: 10, primary: true, priceWei: "999087916320000" },
].map((c) => ({ ...c, owner, tx: registerTx({ label: c.label, owner, years: c.years, primary: c.primary, priceWei: BigInt(c.priceWei) }) }));
writeFileSync(new URL("../tests/fixtures/register.json", import.meta.url), JSON.stringify(cases, null, 2) + "\n");
console.log(`wrote ${cases.length} cases`);
