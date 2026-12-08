// Native data cloak: detect sensitive prompt data, replace it with synthetics,
// and restore the originals in responses. The vault is per request and in memory.
import { createHash, randomBytes } from 'node:crypto';
import { normalizeDataCloakConfig } from '../util/data_cloak_config.js';
import { detectText } from './data_cloak_patterns.js';
import { seededRandom, synthesize } from './data_cloak_synth.js';
import { KNOWN_PAYLOAD_KEYS, sensitiveKeyPolicy } from './data_cloak_keys.js';
import { decodeEntities, foldHomoglyphs } from './data_cloak_encoding.js';
import { createSchemaCloaker } from './data_cloak_schema.js';
import { createMessageCloaker } from './data_cloak_message.js';
import { createResponseRestorer } from './data_cloak_restore.js';

const MAX_TEXT_BYTES = 1_000_000;
export const DATA_CLOAK_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const DATA_CLOAK_MAX_SCAN_BYTES = 4 * 1024 * 1024;
export const DATA_CLOAK_MAX_SCAN_MS = 250;
const VAULT_LIMIT = 2000;
const MAX_DEPTH = 32;
const SYNTHETIC_MARKER = /SYNTH|@|198\.18\.|\+1 555|\d{4} \d{4} \d{4} \d{4}|-----BEGIN|eyJ|synth-db\.example/i;

// Normalizes a synthetic for whitespace- and case-insensitive leftover checks.
function normalizeSynthetic(value) {
  return value.replace(/\s+/g, '').replace(/[\u200B-\u200D\uFEFF]/g, '').toLowerCase();
}

// Error raised when cloaking or restoration cannot be completed safely.
export class DataCloakError extends Error {
  constructor(message, status = 400, code = 'data_cloak_failed') {
    super(message);
    this.name = 'DataCloakError';
    this.status = status;
    this.code = code;
  }
}


// Escapes a string for use inside a regular expression.
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Creates a request-scoped data cloak engine.
export function createDataCloak(config) {
  const normalized = normalizeDataCloakConfig(config);
  if (!normalized) return null;
  const salt = randomBytes(8).toString('hex');
  const compiledRules = (normalized.customRules ?? []).map((rule) => ({
    ...rule, regex: new RegExp(rule.pattern, 'g'),
  }));
  const forward = new Map();
  const reverse = new Map();
  const stringCache = new Map();
  let restorePattern = null;
  let restoreLookup = null;
  let partialPattern = null;

  // Builds the restore matcher once the cloak pass is complete.
  function buildRestoreMatcher() {
    if (restorePattern || reverse.size === 0) return;
    const values = [...reverse.keys()].sort((a, b) => b.length - a.length);
    restorePattern = new RegExp(values.map(escapeRegExp).join('|'), 'gi');
    restoreLookup = new Map();
    for (const [synthetic, original] of reverse) {
      restoreLookup.set(synthetic, original);
      restoreLookup.set(synthetic.toLowerCase(), original);
    }
    const partials = new Set();
    for (const [synthetic, original] of reverse) {
      const normalized = normalizeSynthetic(synthetic);
      if (!normalized) continue;
      partials.add(normalized);
      if (normalized.length > 16) {
        const normalizedOriginal = normalizeSynthetic(original);
        const prefix = normalized.slice(0, 16);
        const suffix = normalized.slice(-16);
        if (!normalizedOriginal.startsWith(prefix)) partials.add(prefix);
        if (!normalizedOriginal.endsWith(suffix)) partials.add(suffix);
      }
    }
    partialPattern = partials.size > 0
      ? new RegExp([...partials].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), 'i')
      : null;
  }

  // Returns a synthetic for one detection that does not collide with the current string's values.
  function syntheticFor(detection, sources) {
    if (forward.has(detection.value)) return forward.get(detection.value);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const random = seededRandom(createHash('sha256').update(`${salt}:${attempt}:${detection.value}`).digest());
      const synthetic = synthesize(detection, random);
      if (reverse.has(synthetic)) continue;
      let conflict = false;
      for (const source of sources) {
        if (synthetic.includes(source)) {
          conflict = true;
          break;
        }
      }
      if (conflict) continue;
      if (forward.size >= VAULT_LIMIT) {
        throw new DataCloakError('Data cloak vault limit exceeded', 413, 'data_cloak_vault_limit');
      }
      forward.set(detection.value, synthetic);
      reverse.set(synthetic, detection.value);
      restorePattern = null;
      restoreLookup = null;
      return synthetic;
    }
    throw new DataCloakError('Could not allocate a unique synthetic', 500, 'data_cloak_synthesis_failed');
  }

  // Adds one detection set to the request statistics.
  function recordDetections(detections, stats) {
    for (const detection of detections) {
      stats.count += 1;
      stats.categories[detection.group] += 1;
      stats.patterns[detection.pattern] = (stats.patterns[detection.pattern] || 0) + 1;
    }
  }

  // Enforces the per-string and per-request scan budgets.
  function checkScan(value, stats) {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > MAX_TEXT_BYTES) {
      throw new DataCloakError('Text is too large for data cloak', 413, 'data_cloak_input_too_large');
    }
    if (stats.scannedBytes + bytes > DATA_CLOAK_MAX_SCAN_BYTES) {
      throw new DataCloakError('Request exceeds the data cloak scan budget', 413, 'data_cloak_scan_limit');
    }
    if (performance.now() - stats.startedAt > DATA_CLOAK_MAX_SCAN_MS) {
      throw new DataCloakError('Data cloak scan timed out', 503, 'data_cloak_scan_timeout');
    }
    stats.scannedBytes += bytes;
  }

  // Forces a synthetic for a value identified by its JSON key.
  function cloakForced(value, category, group, stats) {
    if (typeof value !== 'string' || value.length === 0) return value;
    checkScan(value, stats);
    const detection = { start: 0, end: value.length, category, group, pattern: 'key_name', value };
    const synthetic = syntheticFor(detection, [value]);
    stats.count += 1;
    stats.categories[group] += 1;
    stats.patterns.key_name = (stats.patterns.key_name || 0) + 1;
    return synthetic;
  }

  // Returns the group of a decoded secret when the strict decode pass is enabled.
  function encodedSecret(value) {
    if (!normalized.decode || value.length > 4096) return null;
    if (/%[0-9A-Fa-f]{2}/.test(value)) {
      try {
        const decoded = decodeURIComponent(value);
        if (decoded !== value) {
          const found = detectText(decoded, normalized, compiledRules);
          if (found.length > 0) return found[0].group;
          try {
            const doubleDecoded = decodeURIComponent(decoded);
            if (doubleDecoded !== decoded) {
              const nested = detectText(doubleDecoded, normalized, compiledRules);
              if (nested.length > 0) return nested[0].group;
            }
          } catch {
            // A second malformed layer is not a cloak candidate.
          }
        }
      } catch {
        // Malformed percent encoding is not a cloak candidate.
      }
    }
    const blobs = value.match(/[A-Za-z0-9+/]{40,}={0,2}/g) ?? [];
    for (const blob of blobs) {
      if (blob.length < value.length * 0.5) continue;
      try {
        const decoded = Buffer.from(blob, 'base64').toString('utf8');
        if (!decoded || decoded.includes('\uFFFD')) continue;
        const found = detectText(decoded, normalized, compiledRules);
        if (found.length > 0) return found[0].group;
      } catch {
        // Invalid base64 is not a cloak candidate.
      }
    }
    const stripped = value.replace(/[\u200B-\u200D\uFEFF]/g, '');
    const variants = [stripped.normalize('NFKC'), decodeEntities(stripped), foldHomoglyphs(stripped)];
    for (const variant of variants) {
      if (!variant || variant === value) continue;
      const found = detectText(variant, normalized, compiledRules);
      if (found.length > 0) return found[0].group;
    }
    return null;
  }

  // Cloaks one string, reusing a previous scan for identical values.
  function cloakString(value, stats) {
    if (typeof value !== 'string' || value.length === 0) return value;
    const cached = stringCache.get(value);
    if (cached) {
      recordDetections(cached.detections, stats);
      return cached.cloaked;
    }
    if (normalized.decode) {
      const encodedGroup = encodedSecret(value);
      if (encodedGroup) {
        const synthetic = cloakForced(value, 'ENCODED', encodedGroup, stats);
        if (stringCache.size < VAULT_LIMIT) {
          stringCache.set(value, { cloaked: synthetic, detections: [{ group: encodedGroup, pattern: 'encoded' }] });
        }
        return synthetic;
      }
    }
    checkScan(value, stats);
    const detections = detectText(value, normalized, compiledRules);
    if (detections.length === 0) {
      if (stringCache.size < VAULT_LIMIT) stringCache.set(value, { cloaked: value, detections });
      return value;
    }
    let output = value;
    const sources = detections.map((item) => item.value);
    for (let index = detections.length - 1; index >= 0; index -= 1) {
      const detection = detections[index];
      const synthetic = syntheticFor(detection, sources);
      output = `${output.slice(0, detection.start)}${synthetic}${output.slice(detection.end)}`;
    }
    if (detections.length > 0) {
      const leakPattern = new RegExp(detections.map((item) => escapeRegExp(item.value)).join('|'));
      if (leakPattern.test(output)) {
        throw new DataCloakError('Data cloak leak detected', 500, 'data_cloak_leak_detected');
      }
    }
    recordDetections(detections, stats);
    if (stringCache.size < VAULT_LIMIT) stringCache.set(value, { cloaked: output, detections });
    return output;
  }

  // Cloaks a message content value, including text-part arrays.
  function cloakContent(content, stats) {
    if (typeof content === 'string') return cloakString(content, stats);
    if (!Array.isArray(content)) return content;
    let changed = false;
    const next = content.map((part) => {
      if (!part || typeof part !== 'object') return part;
      if (part.type === 'image_url' || part.type === 'input_image') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        if (typeof url === 'string' && /^https?:\/\/[^\s/:@]+:[^\s/@]+@/i.test(url)) {
          throw new DataCloakError('Image URL contains credentials', 400, 'data_cloak_image_credentials');
        }
      }
      if (part.type === 'text' && typeof part.text === 'string') {
        const text = cloakString(part.text, stats);
        if (text !== part.text) {
          changed = true;
          return { ...part, text };
        }
      }
      return part;
    });
    return changed ? next : content;
  }

  // Cloaks an array of strings, returning the original array when unchanged.
  function cloakArrayStrings(values, stats) {
    let changed = false;
    const next = values.map((item) => {
      if (typeof item !== 'string') return item;
      const cloaked = cloakString(item, stats);
      if (cloaked !== item) changed = true;
      return cloaked;
    });
    return changed ? next : values;
  }

  // Cloaks a JSON-shaped tool argument string by key and value, preserving plain text fallback.
  function cloakJsonString(value, stats) {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) {
      return cloakString(value, stats);
    }
    try {
      const parsed = JSON.parse(value);
      const cloaked = cloakDeepStrings(parsed, stats);
      return cloaked === parsed ? value : JSON.stringify(cloaked);
    } catch {
      return cloakString(value, stats);
    }
  }

  const cloakMessage = createMessageCloaker({
    cloakString, cloakContent, cloakJsonString, cloakDeepStrings,
  });

  // Cloaks a Responses API input value, which can be a string or message items.
  function cloakInput(input, stats) {
    if (typeof input === 'string') return cloakString(input, stats);
    if (!Array.isArray(input)) return input;
    let changed = false;
    const next = input.map((item) => {
      if (typeof item === 'string') {
        const cloaked = cloakString(item, stats);
        if (cloaked !== item) changed = true;
        return cloaked;
      }
      if (item && typeof item === 'object') {
        const cloaked = cloakMessage(item, stats);
        if (cloaked !== item) changed = true;
        return cloaked;
      }
      return item;
    });
    return changed ? next : input;
  }

  // Recursively cloaks every string value in an arbitrary JSON object.
  function cloakDeepStrings(value, stats, key = '', depth = 0) {
    if (depth > MAX_DEPTH) {
      throw new DataCloakError('Payload nesting too deep', 413, 'data_cloak_depth_limit');
    }
    if (typeof value === 'string') {
      const policy = sensitiveKeyPolicy(key);
      return policy
        ? cloakForced(value, policy.category, policy.group, stats)
        : cloakString(value, stats);
    }
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const mapped = cloakDeepStrings(item, stats, key, depth + 1);
        if (mapped !== item) changed = true;
        return mapped;
      });
      return changed ? next : value;
    }
    if (value && typeof value === 'object') {
      let changed = false;
      const next = {};
      for (const [childKey, item] of Object.entries(value)) {
        const mapped = cloakDeepStrings(item, stats, childKey, depth + 1);
        if (mapped !== item) changed = true;
        next[childKey] = mapped;
      }
      return changed ? next : value;
    }
    return value;
  }

  const cloakSchema = createSchemaCloaker({
    cloakString, DataCloakError, maxDepth: MAX_DEPTH,
  });

  // Cloaks the prompt-bearing fields of an OpenAI-compatible payload with copy-on-write.
  function cloakPayload(payload) {
    const stats = {
      count: 0,
      categories: { secrets: 0, credentials: 0, pii: 0 },
      patterns: {},
      scannedBytes: 0,
      startedAt: performance.now(),
    };
    let clone = null;
    const assign = (key, value) => {
      if (value === payload[key]) return;
      if (!clone) clone = { ...payload };
      clone[key] = value;
    };

    if (Array.isArray(payload.messages)) {
      let messagesChanged = false;
      const messages = payload.messages.map((message) => {
        const cloaked = cloakMessage(message, stats);
        if (cloaked !== message) messagesChanged = true;
        return cloaked;
      });
      if (messagesChanged) assign('messages', messages);
    }

    if (typeof payload.prompt === 'string') assign('prompt', cloakString(payload.prompt, stats));
    else if (Array.isArray(payload.prompt)) assign('prompt', cloakArrayStrings(payload.prompt, stats));
    if (typeof payload.input === 'string' || Array.isArray(payload.input)) {
      assign('input', cloakInput(payload.input, stats));
    }
    if (typeof payload.system === 'string') assign('system', cloakString(payload.system, stats));
    if (typeof payload.user === 'string') assign('user', cloakString(payload.user, stats));
    if (payload.metadata && typeof payload.metadata === 'object') {
      assign('metadata', cloakDeepStrings(payload.metadata, stats));
    }

    if (Array.isArray(payload.tools)) {
      let toolsChanged = false;
      const tools = payload.tools.map((tool) => {
        const description = tool?.function?.description;
        const parameters = tool?.function?.parameters;
        const cloakedDescription = typeof description === 'string' ? cloakString(description, stats) : description;
        const cloakedParameters = parameters && typeof parameters === 'object'
          ? cloakSchema(parameters, stats) : parameters;
        if (cloakedDescription === description && cloakedParameters === parameters) return tool;
        toolsChanged = true;
        return {
          ...tool,
          function: {
            ...tool.function,
            ...(cloakedDescription === description ? {} : { description: cloakedDescription }),
            ...(cloakedParameters === parameters ? {} : { parameters: cloakedParameters }),
          },
        };
      });
      if (toolsChanged) assign('tools', tools);
    }
    if (Array.isArray(payload.functions)) {
      let functionsChanged = false;
      const functions = payload.functions.map((fn) => {
        const description = fn?.description;
        const cloaked = typeof description === 'string' ? cloakString(description, stats) : description;
        if (cloaked === description) return fn;
        functionsChanged = true;
        return { ...fn, description: cloaked };
      });
      if (functionsChanged) assign('functions', functions);
    }
    if (typeof payload.instructions === 'string') {
      assign('instructions', cloakString(payload.instructions, stats));
    }
    for (const [key, value] of Object.entries(payload)) {
      if (KNOWN_PAYLOAD_KEYS.has(key)) continue;
      if (typeof value === 'string') {
        const policy = sensitiveKeyPolicy(key);
        assign(key, policy
          ? cloakForced(value, policy.category, policy.group, stats)
          : cloakString(value, stats));
      } else if (value && typeof value === 'object') {
        assign(key, cloakDeepStrings(value, stats, key));
      }
    }

    const blockAll = normalized.mode === 'block' && stats.count > 0;
    const blocked = blockAll
      || normalized.blockCategories.some((group) => stats.categories[group] > 0);
    return { payload: blocked || !clone ? payload : clone, blocked, stats };
  }

  // Clears every vault and cache reference held by this request.
  function destroy() {
    forward.clear();
    reverse.clear();
    stringCache.clear();
    restorePattern = null;
    restoreLookup = null;
    partialPattern = null;
  }

  // Restores synthetics in one string.
  function restoreText(value) {
    if (typeof value !== 'string' || reverse.size === 0) return value;
    buildRestoreMatcher();
    const restored = value.replace(restorePattern, (match) => restoreLookup.get(match)
      ?? restoreLookup.get(match.toLowerCase()) ?? match);
    restorePattern.lastIndex = 0;
    if (restorePattern.test(restored)) {
      restorePattern.lastIndex = 0;
      throw new DataCloakError('Response contains an unrestored synthetic', 502, 'data_cloak_restore_incomplete');
    }
    restorePattern.lastIndex = 0;
    if (partialPattern && SYNTHETIC_MARKER.test(restored)
      && partialPattern.test(normalizeSynthetic(restored))) {
      throw new DataCloakError('Response contains a mangled synthetic', 502, 'data_cloak_restore_incomplete');
    }
    return restored;
  }

  const { restoreValue, restoreJsonBuffer } = createResponseRestorer({
    restoreText,
    isEmpty: () => reverse.size === 0,
    DataCloakError,
    maxResponseBytes: DATA_CLOAK_MAX_RESPONSE_BYTES,
    maxDepth: MAX_DEPTH,
  });

  const QUICK_SSE = /SYNTH|@example\.com|\+1 555 |198\.18\.|198\.51\.100\.|\d{4} \d{4} \d{4} \d{4}|eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/;
  let partialPrefixes = null;
  let maxSyntheticLength = 0;

  // Builds the set of synthetic prefixes used to hold back split SSE deltas.
  function buildPartialPrefixes() {
    if (partialPrefixes || reverse.size === 0) return;
    partialPrefixes = new Set();
    for (const synthetic of reverse.keys()) {
      maxSyntheticLength = Math.max(maxSyntheticLength, synthetic.length);
      for (let length = 1; length < synthetic.length; length += 1) {
        const prefix = synthetic.slice(0, length);
        if (!reverse.has(prefix)) partialPrefixes.add(prefix);
      }
    }
  }

  // Emits the part of a combined delta that cannot be a synthetic prefix.
  function emitWithoutPartial(combined, carries, key) {
    let suffix = '';
    const limit = Math.min(maxSyntheticLength - 1, combined.length);
    for (let length = limit; length > 0; length -= 1) {
      const candidate = combined.slice(-length);
      if (partialPrefixes.has(candidate)) {
        suffix = candidate;
        break;
      }
    }
    carries.set(key, suffix);
    return combined.slice(0, combined.length - suffix.length);
  }

  // Restores one SSE data line, carrying split synthetics into the next delta.
  function restoreSseLine(line, carries) {
    if (!line.startsWith('data:')) return line;
    const raw = line.slice(5).trimStart();
    if (!raw || raw === '[DONE]') return line;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return line;
    }
    let changed = false;
    if (Array.isArray(parsed.choices)) {
      buildPartialPrefixes();
      for (const choice of parsed.choices) {
        const index = choice.index ?? 0;
        for (const [field, prefix] of [['content', 'c'], ['reasoning_content', 'r'], ['reasoning', 'g']]) {
          const value = choice?.delta?.[field];
          if (typeof value !== 'string') continue;
          const key = `${prefix}:${index}`;
          const combined = `${carries.get(key) ?? ''}${value}`;
          const emit = emitWithoutPartial(combined, carries, key);
          if (emit !== value) {
            choice.delta[field] = emit;
            changed = true;
          }
        }
        if (Array.isArray(choice?.delta?.tool_calls)) {
          for (const toolCall of choice.delta.tool_calls) {
            const args = toolCall?.function?.arguments;
            if (typeof args !== 'string') continue;
            const toolIndex = toolCall.index ?? 0;
            const key = `t:${index}:${toolIndex}`;
            const combined = `${carries.get(key) ?? ''}${args}`;
            const emit = emitWithoutPartial(combined, carries, key);
            if (emit !== args) {
              toolCall.function.arguments = emit;
              changed = true;
            }
          }
        }
      }
    }
    const output = changed || QUICK_SSE.test(line) ? restoreValue(parsed) : parsed;
    return `data: ${JSON.stringify(output)}`;
  }

  // Creates a transform stream that restores synthetics in SSE data lines.
  function createSseRestoreStream() {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const carries = new Map();
    let buffer = '';
    return new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          controller.enqueue(encoder.encode(`${restoreSseLine(line, carries)}\n`));
          newline = buffer.indexOf('\n');
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) controller.enqueue(encoder.encode(restoreSseLine(buffer, carries)));
        const pending = [...carries.values()].some(Boolean);
        destroy();
        if (pending) {
          throw new DataCloakError(
            'Response ended with a partial synthetic', 502, 'data_cloak_restore_incomplete',
          );
        }
      },
      cancel() {
        destroy();
      },
    });
  }

  return {
    cloakPayload,
    restoreText,
    restoreValue,
    restoreJsonBuffer,
    createSseRestoreStream,
    destroy,
  };
}
