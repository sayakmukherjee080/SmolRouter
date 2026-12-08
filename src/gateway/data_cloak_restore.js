// Recursive response value restoration and buffered JSON restore.
export function createResponseRestorer({
  restoreText, isEmpty, DataCloakError, maxResponseBytes, maxDepth,
}) {
  // Recursively restores synthetics in a parsed JSON value.
  function restoreValue(value, depth = 0) {
    if (depth > maxDepth) {
      throw new DataCloakError('Response nesting too deep', 502, 'data_cloak_restore_failed');
    }
    if (typeof value === 'string') return restoreText(value);
    if (Array.isArray(value)) return value.map((item) => restoreValue(item, depth + 1));
    if (value && typeof value === 'object') {
      const output = {};
      for (const [key, item] of Object.entries(value)) output[key] = restoreValue(item, depth + 1);
      return output;
    }
    return value;
  }

  // Restores a buffered JSON response, failing closed on parse errors.
  function restoreJsonBuffer(buffer) {
    if (isEmpty()) return buffer;
    if (buffer.length > maxResponseBytes) {
      throw new DataCloakError('Response is too large for data cloak', 502, 'data_cloak_response_too_large');
    }
    let parsed;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      throw new DataCloakError('Response JSON could not be restored', 502, 'data_cloak_restore_failed');
    }
    return Buffer.from(JSON.stringify(restoreValue(parsed)), 'utf8');
  }

  return { restoreValue, restoreJsonBuffer };
}
