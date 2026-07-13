import { handleNewsDeepDiveCommand } from "./news/news-deep-dive.mjs";

const TOOL_COMMAND_HANDLERS = Object.freeze([
  handleNewsDeepDiveCommand,
]);

export async function handleToolCommand({ text, config } = {}) {
  for (const handler of TOOL_COMMAND_HANDLERS) {
    const result = await handler({ text, config });
    if (result) return result;
  }
  return null;
}
