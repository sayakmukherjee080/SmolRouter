// JSON-schema string cloaking for tool definitions.
const SCHEMA_SKIP = new Set(['type', 'format', 'pattern', 'enum', 'const', 'required', '$ref', 'name']);

// Creates a schema walker bound to the engine's string cloak and depth limit.
export function createSchemaCloaker({ cloakString, DataCloakError, maxDepth }) {
  return function cloakSchema(value, stats, key = '', depth = 0) {
    if (depth > maxDepth) {
      throw new DataCloakError('Tool schema nesting too deep', 413, 'data_cloak_depth_limit');
    }
    if (typeof value === 'string') {
      return SCHEMA_SKIP.has(key) ? value : cloakString(value, stats);
    }
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const mapped = cloakSchema(item, stats, key, depth + 1);
        if (mapped !== item) changed = true;
        return mapped;
      });
      return changed ? next : value;
    }
    if (value && typeof value === 'object') {
      let changed = false;
      const next = {};
      for (const [childKey, item] of Object.entries(value)) {
        const mapped = cloakSchema(item, stats, childKey, depth + 1);
        if (mapped !== item) changed = true;
        next[childKey] = mapped;
      }
      return changed ? next : value;
    }
    return value;
  };
}
