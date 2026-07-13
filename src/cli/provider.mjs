import { parseProviderSwitchCommand, providerDisplayName, providerSelectionDisplayName, providerSwitchUsage } from "../providers/provider-switch.mjs";
import { readProviderState, writeProviderState } from "../providers/provider-state.mjs";

const requested = String(process.argv[2] || "").trim();
const flags = process.argv.slice(3).map((arg) => String(arg || "").trim().toLowerCase()).filter(Boolean);
const hasAll = flags.includes("-all");
const hasMain = flags.includes("-main");
const scope = hasAll && hasMain ? null : hasAll ? "all" : hasMain ? "main" : "chat";

if (!requested || requested === "status") {
  const state = await readProviderState();
  console.log(JSON.stringify({
    ok: true,
    provider: state.provider,
    model: state.model,
    main: {
      provider: state.provider,
      model: state.model,
      displayName: providerSelectionDisplayName({ provider: state.provider, model: state.model }),
    },
    chat: {
      ...state.chat,
      displayName: providerSelectionDisplayName(state.chat),
    },
    displayName: providerDisplayName(state.provider),
    updatedAt: state.updatedAt,
    usage: providerSwitchUsage(),
  }, null, 2));
  process.exit(0);
}

const command = parseProviderSwitchCommand(`/m ${requested}${scope === "all" ? " -all" : scope === "main" ? " -main" : ""}`);
if (!command?.selection || !scope) {
  console.error(providerSwitchUsage());
  process.exit(1);
}

const state = await writeProviderState(requested, undefined, { all: scope === "all", scope });
console.log(JSON.stringify({
  ok: true,
  provider: state.provider,
  model: state.model,
  scope,
  main: {
    provider: state.provider,
    model: state.model,
    displayName: providerSelectionDisplayName({ provider: state.provider, model: state.model }),
  },
  chat: {
    ...state.chat,
    displayName: providerSelectionDisplayName(state.chat),
  },
  displayName: providerDisplayName(state.provider),
  updatedAt: state.updatedAt,
}, null, 2));
