// Cloaks one chat message, including content, tool arguments, and name.
export function createMessageCloaker({ cloakString, cloakContent, cloakJsonString, cloakDeepStrings }) {
  return function cloakMessage(message, stats) {
    if (!message || typeof message !== 'object') return message;
    let changed = false;
    const next = { ...message };
    const content = cloakContent(message.content, stats);
    if (content !== message.content) {
      next.content = content;
      changed = true;
    }
    if (Array.isArray(message.tool_calls)) {
      let callsChanged = false;
      const calls = message.tool_calls.map((call) => {
        const args = call?.function?.arguments;
        if (typeof args === 'string') {
          const cloakedArgs = cloakJsonString(args, stats);
          if (cloakedArgs === args) return call;
          callsChanged = true;
          return { ...call, function: { ...call.function, arguments: cloakedArgs } };
        }
        if (args && typeof args === 'object') {
          const cloakedArgs = cloakDeepStrings(args, stats);
          if (cloakedArgs === args) return call;
          callsChanged = true;
          return { ...call, function: { ...call.function, arguments: cloakedArgs } };
        }
        return call;
      });
      if (callsChanged) {
        next.tool_calls = calls;
        changed = true;
      }
    }
    if (typeof message.function_call?.arguments === 'string') {
      const args = cloakJsonString(message.function_call.arguments, stats);
      if (args !== message.function_call.arguments) {
        next.function_call = { ...message.function_call, arguments: args };
        changed = true;
      }
    }
    if (typeof message.name === 'string') {
      const name = cloakString(message.name, stats);
      if (name !== message.name) {
        next.name = name;
        changed = true;
      }
    }
    return changed ? next : message;
  };
}
