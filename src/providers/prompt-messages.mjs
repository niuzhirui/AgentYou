export function textPart(text, type = "input_text") {
  return { type, text: String(text || "") };
}

export function userTextMessage(text) {
  return {
    role: "user",
    content: [textPart(text, "input_text")],
  };
}

export function developerTextMessage(text) {
  return {
    role: "developer",
    content: [textPart(text, "input_text")],
  };
}

export function contextTextMessage(text) {
  return {
    role: "context",
    content: [textPart(text, "input_text")],
  };
}

export function systemTextMessage(text) {
  return {
    role: "system",
    content: [textPart(text, "input_text")],
  };
}

export function assistantTextMessage(text, id = "") {
  const message = {
    role: "assistant",
    content: [{ ...textPart(text, "output_text"), annotations: [] }],
  };
  if (id) {
    message.type = "message";
    message.id = id;
    message.status = "completed";
  }
  return message;
}

export function textFromMessageContent(content) {
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : [])
    .map((part) => {
      if (part?.type === "input_text" || part?.type === "output_text" || part?.type === "text") {
        return String(part.text || "");
      }
      if (part?.type === "input_image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function normalizeTextInput({ input, inputText } = {}) {
  return Array.isArray(input) ? input : [userTextMessage(inputText || "")];
}

export function openAiInputToChatMessages({ instructions = "", input, inputText = "" } = {}) {
  const system = [String(instructions || "").trim()].filter(Boolean);
  const messages = [];
  let seenConversation = false;
  for (const item of normalizeTextInput({ input, inputText })) {
    const text = textFromMessageContent(item?.content).trim();
    if (!text) continue;
    if (item.role === "context") {
      seenConversation = true;
      messages.push({ role: "user", content: ["【CONTEXT_DATA】", text].join("\n") });
      continue;
    }
    if (item.role === "developer" || item.role === "system") {
      if (!seenConversation) {
        system.push(text);
      } else {
        messages.push({
          role: "user",
          content: [`【${item.role === "developer" ? "DEVELOPER_CONTEXT" : "SYSTEM_CONTEXT"}】`, text].join("\n"),
        });
      }
      continue;
    }
    const role = item.role === "assistant" ? "assistant" : "user";
    seenConversation = true;
    messages.push({ role, content: text });
  }
  if (messages.length === 0) messages.push({ role: "user", content: "" });
  return system.length
    ? [{ role: "system", content: system.join("\n\n") }, ...messages]
    : messages;
}

export function responsesApiTextInput({ input, inputText = "" } = {}) {
  const messages = [];
  for (const item of normalizeTextInput({ input, inputText })) {
    const text = textFromMessageContent(item?.content).trim();
    if (!text) continue;
    const role = item.role === "assistant"
      ? "assistant"
      : item.role === "context"
        ? "user"
      : item.role === "developer"
        ? "developer"
        : item.role === "system"
          ? "system"
          : "user";
    messages.push({ role, content: item.role === "context" ? ["【CONTEXT_DATA】", text].join("\n") : text });
  }
  return messages.length ? messages : [{ role: "user", content: "" }];
}

export function renderPromptForTextOnly({ instructions = "", input, inputText = "" } = {}) {
  const sections = [];
  const root = String(instructions || "").trim();
  if (root) sections.push(["【ROOT_INSTRUCTIONS】", root].join("\n"));
  for (const item of normalizeTextInput({ input, inputText })) {
    const text = textFromMessageContent(item?.content).trim();
    if (!text) continue;
    const role = item.role === "assistant"
      ? "ASSISTANT"
      : item.role === "context"
        ? "CONTEXT_DATA"
      : item.role === "developer"
        ? "DEVELOPER_CONTEXT"
        : item.role === "system"
          ? "SYSTEM_CONTEXT"
          : "USER";
    sections.push([`【${role}】`, text].join("\n"));
  }
  return sections.join("\n\n");
}
