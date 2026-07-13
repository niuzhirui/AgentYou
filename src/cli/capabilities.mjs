import { declaredCapabilityDescriptors } from "../tools/catalog.mjs";

const command = process.argv[2] || "list";

if (command === "list") {
  console.log(JSON.stringify({
    ok: true,
    mode: "declared-contracts",
    capabilities: declaredCapabilityDescriptors(),
  }, null, 2));
} else {
  throw new Error(`Capability CLI only lists declared contracts. Live invocation requires runtime dependencies: ${command}`);
}
