// Data cloak configuration shared by token storage and the gateway engine.
export const DATA_CLOAK_MODES = new Set(['off', 'cloak', 'block']);
export const DATA_CLOAK_GROUPS = new Set(['secrets', 'credentials', 'pii']);
export const DATA_CLOAK_DEFAULT_GROUPS = ['secrets', 'credentials', 'pii'];
export const DATA_CLOAK_DEFAULT_ENTROPY_THRESHOLD = 4.5;

// Returns whether a custom pattern has a common catastrophic-backtracking shape.
function unsafePattern(pattern) {
  if (/\\[1-9]/.test(pattern)) return true;
  if (/\((?:\?:)?[^)]*(?:[+*]|\{\d)[^)]*\)(?:[+*]|\{\d)/.test(pattern)) return true;
  if (/\((?:\?:)?[^)]*\|[^)]*\)(?:[+*]|\{\d)/.test(pattern)) return true;
  return false;
}

// Normalizes a token's data cloak config, or returns null when disabled.
export function normalizeDataCloakConfig(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('data_cloak must be an object or null');
  }
  const allowed = new Set([
    'mode', 'categories', 'blockCategories', 'entropy', 'entropyThreshold',
    'decode', 'customRules', 'allowlist',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`unknown data_cloak setting ${key}`);
  }
  const mode = value.mode === undefined ? 'off' : String(value.mode).toLowerCase();
  if (!DATA_CLOAK_MODES.has(mode)) throw new Error('data_cloak.mode must be off, cloak, or block');
  if (mode === 'off') return null;
  const categories = value.categories === undefined ? [...DATA_CLOAK_DEFAULT_GROUPS] : value.categories;
  if (!Array.isArray(categories) || categories.length === 0) {
    throw new Error('data_cloak.categories must be a non-empty array');
  }
  const normalizedCategories = [...new Set(categories.map((item) => String(item).toLowerCase()))];
  for (const group of normalizedCategories) {
    if (!DATA_CLOAK_GROUPS.has(group)) throw new Error(`unknown data_cloak category ${group}`);
  }
  const blockCategories = value.blockCategories === undefined ? [] : value.blockCategories;
  if (!Array.isArray(blockCategories)) throw new Error('data_cloak.blockCategories must be an array');
  const normalizedBlocked = [...new Set(blockCategories.map((item) => String(item).toLowerCase()))];
  for (const group of normalizedBlocked) {
    if (!normalizedCategories.includes(group)) {
      throw new Error(`data_cloak.blockCategories contains an unselected category ${group}`);
    }
  }
  const entropy = value.entropy === undefined ? true : Boolean(value.entropy);
  const threshold = value.entropyThreshold === undefined
    ? DATA_CLOAK_DEFAULT_ENTROPY_THRESHOLD : Number(value.entropyThreshold);
  if (!Number.isFinite(threshold) || threshold < 3 || threshold > 8) {
    throw new Error('data_cloak.entropyThreshold must be between 3 and 8');
  }
  const decode = value.decode === undefined ? false : Boolean(value.decode);
  const allowlist = value.allowlist === undefined ? [] : value.allowlist;
  if (!Array.isArray(allowlist)) throw new Error('data_cloak.allowlist must be an array');
  const normalizedAllowlist = [...new Set(allowlist.map((item) => String(item)).filter((item) => item.length > 0))];
  if (normalizedAllowlist.length > 100) throw new Error('data_cloak.allowlist is limited to 100 values');
  for (const item of normalizedAllowlist) {
    if (item.length > 200) throw new Error('data_cloak.allowlist values are limited to 200 characters');
  }
  const customRules = value.customRules === undefined ? [] : value.customRules;
  if (!Array.isArray(customRules)) throw new Error('data_cloak.customRules must be an array');
  if (customRules.length > 20) throw new Error('data_cloak.customRules is limited to 20 rules');
  const normalizedRules = customRules.map((rule) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new Error('data_cloak.customRules must contain objects');
    }
    const name = String(rule.name ?? '').trim();
    if (!name || name.length > 64) throw new Error('data_cloak.customRules name must be 1-64 characters');
    const pattern = String(rule.pattern ?? '');
    if (!pattern || pattern.length > 500) {
      throw new Error(`data_cloak.customRules pattern for ${name} must be 1-500 characters`);
    }
    try {
      new RegExp(pattern, 'g');
    } catch {
      throw new Error(`data_cloak.customRules pattern for ${name} is invalid`);
    }
    if (unsafePattern(pattern)) {
      throw new Error(`data_cloak.customRules pattern for ${name} may cause catastrophic backtracking`);
    }
    const group = String(rule.group ?? 'secrets').toLowerCase();
    if (!DATA_CLOAK_GROUPS.has(group)) throw new Error(`data_cloak.customRules group ${group} is invalid`);
    const category = String(rule.category ?? 'CUSTOM').toUpperCase();
    return { name, pattern, group, category };
  });
  return {
    mode,
    categories: normalizedCategories,
    blockCategories: normalizedBlocked,
    entropy,
    entropyThreshold: threshold,
    decode,
    customRules: normalizedRules,
    allowlist: normalizedAllowlist,
  };
}
