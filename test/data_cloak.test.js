// Native data cloak: detection, synthesis, vault isolation, and limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDataCloak, DataCloakError } from '../src/gateway/data_cloak.js';
import { detectText } from '../src/gateway/data_cloak_patterns.js';
import { normalizeDataCloakConfig } from '../src/util/data_cloak_config.js';
import { requestCacheKey } from '../src/gateway/cache.js';

const CLOAK_CONFIG = { mode: 'cloak', categories: ['secrets', 'credentials', 'pii'] };

// Builds a normalized detector config for direct detection tests.
function detectorConfig(overrides = {}) {
  return normalizeDataCloakConfig({ ...CLOAK_CONFIG, ...overrides });
}


test('detectText finds secrets, credentials, and PII without overlapping spans', () => {
  const config = detectorConfig();
  const text = [
    'key sk-proj-abcdefghijklmnopqrstuvwx',
    'db postgres://user:pass@db.example:5432/app',
    'mail alice@example.com card 4111 1111 1111 1111',
    'ip 203.0.113.7',
  ].join(' ');
  const found = detectText(text, config);
  const categories = found.map((item) => item.category);
  assert.ok(categories.includes('API_KEY'), 'provider key detected');
  assert.ok(detectText('mail alice@example.com.', config).some((item) => item.category === 'EMAIL'));
  assert.ok(categories.includes('DSN'), 'database URL detected');
  assert.ok(categories.includes('EMAIL'), 'email detected');
  assert.ok(categories.includes('CREDIT_CARD'), 'card detected');
  assert.ok(categories.includes('IPV4'), 'ipv4 detected');
  const ordered = [...found].sort((a, b) => a.start - b.start);
  for (let index = 1; index < ordered.length; index += 1) {
    assert.ok(ordered[index].start >= ordered[index - 1].end, 'spans do not overlap');
  }
});

test('detects IBAN, SSN, PAN, crypto, URL credentials, Bearer, IPv6, and MAC', () => {
  const config = detectorConfig();
  const text = [
    'iban GB82WEST12345698765432',
    'ssn 123-45-6789',
    'pan ABCDE1234F',
    'eth 0x52908400098527886E0F7030069857D2E4169EE7',
    'btc bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
    'url https://user:secret@example.com/path',
    'auth Bearer abcdefghijklmnop',
    'ipv6 2001:db8:85a3::8a2e:370:7334',
    'mac 00:1A:2B:3C:4D:5E',
  ].join(' ');
  const categories = detectText(text, config).map((item) => item.category);
  for (const category of ['IBAN', 'SSN', 'PAN', 'CRYPTO', 'CREDENTIALS', 'AUTH', 'IPV6', 'MAC']) {
    assert.ok(categories.includes(category), `${category} detected`);
  }
});

test('key-driven redaction covers weak values in metadata and tool arguments', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const payload = {
    messages: [{
      role: 'assistant',
      tool_calls: [{
        function: {
          arguments: { password: 'hunter2', api_key: 'abc123', email: 'alice' },
        },
      }],
    }],
    metadata: { ssn: '123456789', phone: '5550100' },
  };
  const { payload: cloaked, stats } = cloak.cloakPayload(payload);
  const args = cloaked.messages[0].tool_calls[0].function.arguments;
  assert.notEqual(args.password, 'hunter2');
  assert.notEqual(args.api_key, 'abc123');
  assert.notEqual(args.email, 'alice');
  assert.notEqual(cloaked.metadata.ssn, '123456789');
  assert.notEqual(cloaked.metadata.phone, '5550100');
  assert.ok(stats.count >= 5);
});

test('custom rules and allowlist control detection', () => {
  const rule = { name: 'employee', pattern: 'EMP-\\d{6}', group: 'pii', category: 'EMPLOYEE' };
  const config = detectorConfig({ customRules: [rule] });
  assert.ok(detectText('badge EMP-123456', config).some((item) => item.pattern === 'employee'));

  const allowed = detectorConfig({ customRules: [rule], allowlist: ['alice@example.com'] });
  assert.equal(detectText('mail alice@example.com', allowed).length, 0);
  assert.ok(detectText('mail bob@example.com', allowed).some((item) => item.category === 'EMAIL'));
});

test('strict decode cloaks URL-encoded and base64 secrets', () => {
  const urlEncoded = encodeURIComponent('mail alice@example.com');
  const off = createDataCloak(CLOAK_CONFIG).cloakPayload({ messages: [{ role: 'user', content: urlEncoded }] });
  assert.equal(off.stats.count, 0, 'URL encoding hides the secret without decode');

  const on = createDataCloak({ ...CLOAK_CONFIG, decode: true });
  const urlResult = on.cloakPayload({ messages: [{ role: 'user', content: urlEncoded }] });
  assert.ok(urlResult.stats.count >= 1);
  assert.ok(!urlResult.payload.messages[0].content.includes('alice%40example.com'));

  const base64 = Buffer.from('please contact alice@example.com as soon as possible').toString('base64');
  const base64Result = on.cloakPayload({ messages: [{ role: 'user', content: base64 }] });
  assert.ok(base64Result.stats.count >= 1);
  assert.ok(!base64Result.payload.messages[0].content.includes(base64));
});

test('credit card detection requires a valid Luhn checksum', () => {
  const config = detectorConfig();
  assert.ok(detectText('pay 4111 1111 1111 1111', config).some((item) => item.category === 'CREDIT_CARD'));
  assert.ok(detectText('text 0-0 4111 1111 1111 1111', config).some((item) => item.category === 'CREDIT_CARD'));
  assert.equal(detectText('pay 4111 1111 1111 1112', config).length, 0);
});

test('detects common names and street addresses in context', () => {
  const config = detectorConfig();
  const categories = detectText('Mail John Smith at 123 Main Street, Springfield', config)
    .map((item) => item.category);
  assert.ok(categories.includes('PERSON'), 'name after a capitalized word detected');
  assert.ok(categories.includes('ADDRESS'), 'street address detected');
});

test('detects names from person context and non-US addresses', () => {
  const config = detectorConfig();
  assert.ok(detectText('Priya Sharma met with the team', config)
    .some((item) => item.category === 'PERSON' && item.value === 'Priya Sharma'));
  assert.ok(detectText('Contact Priya Sharma today', config)
    .some((item) => item.category === 'PERSON' && item.value === 'Priya Sharma'));
  assert.ok(detectText('Office at 12 MG Road, Bengaluru', config)
    .some((item) => item.category === 'ADDRESS' && item.value.startsWith('12 MG Road')));
  assert.ok(detectText('Ship to PO Box 1234, Springfield', config)
    .some((item) => item.category === 'ADDRESS'));
  assert.equal(detectText('New York met with the league', config).length, 0, 'place name is not a person');
});

test('mangled synthetics fail closed instead of leaking fragments', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const { payload } = cloak.cloakPayload({
    messages: [{ role: 'user', content: 'mail alice@example.com' }],
  });
  const synthetic = payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
  for (const mangled of [synthetic.replace('@', ' @ '), synthetic.slice(0, -3)]) {
    assert.throws(
      () => cloak.restoreText(mangled),
      (error) => error instanceof DataCloakError
        && error.code === 'data_cloak_restore_incomplete'
        && error.status === 502,
    );
  }
});

test('config normalization rejects unknown modes, categories, and thresholds', () => {
  assert.equal(normalizeDataCloakConfig(null), null);
  assert.equal(normalizeDataCloakConfig({ mode: 'off' }), null);
  assert.throws(() => normalizeDataCloakConfig({ mode: 'mask' }), /off, cloak, or block/);
  assert.throws(() => normalizeDataCloakConfig({ mode: 'cloak', categories: ['names'] }), /unknown data_cloak category/);
  assert.throws(() => normalizeDataCloakConfig({ mode: 'cloak', entropyThreshold: 9 }), /between 3 and 8/);
  assert.throws(
    () => normalizeDataCloakConfig({ mode: 'cloak', categories: ['pii'], blockCategories: ['secrets'] }),
    /unselected category/,
  );
  assert.throws(
    () => normalizeDataCloakConfig({ mode: 'cloak', customRules: [{ name: 'bad', pattern: '(', group: 'pii' }] }),
    /invalid/,
  );
  assert.throws(
    () => normalizeDataCloakConfig({
      mode: 'cloak',
      customRules: Array.from({ length: 21 }, (_, index) => ({ name: `r${index}`, pattern: 'x', group: 'pii' })),
    }),
    /limited to 20/,
  );
  assert.throws(
    () => normalizeDataCloakConfig({
      mode: 'cloak',
      allowlist: Array.from({ length: 101 }, (_, index) => `value${index}`),
    }),
    /limited to 100/,
  );
  const normalized = normalizeDataCloakConfig({
    mode: 'cloak',
    decode: true,
    customRules: [{ name: 'employee', pattern: 'EMP-\\d{6}', group: 'pii' }],
    allowlist: ['alice@example.com'],
  });
  assert.equal(normalized.decode, true);
  assert.equal(normalized.customRules[0].pattern, 'EMP-\\d{6}');
  assert.deepEqual(normalized.allowlist, ['alice@example.com']);
});

test('cloakPayload replaces values consistently and restores them from the vault', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const payload = {
    messages: [
      { role: 'system', content: 'Reply to alice@example.com' },
      {
        role: 'assistant',
        content: 'working',
        tool_calls: [{ id: '1', type: 'function', function: { name: 'lookup', arguments: '{"email":"alice@example.com"}' } }],
      },
    ],
    prompt: 'alice@example.com',
    input: 'alice@example.com',
    tools: [{ type: 'function', function: { name: 'f', description: 'for alice@example.com' } }],
  };
  const { payload: cloaked, blocked, stats } = cloak.cloakPayload(payload);
  assert.equal(blocked, false);
  assert.equal(stats.categories.pii, 5, 'system, tool arguments, prompt, input, tool description');
  const synthetic = cloaked.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
  assert.notEqual(synthetic, 'alice@example.com');
  assert.ok(!cloaked.messages[0].content.includes('alice@example.com'));
  assert.ok(cloaked.messages[1].tool_calls[0].function.arguments.includes(synthetic), 'same synthetic in tool arguments');
  assert.equal(cloaked.prompt, synthetic);
  assert.equal(cloaked.input, synthetic);
  assert.ok(cloaked.tools[0].function.description.includes(synthetic));
  assert.equal(cloak.restoreText(`mail ${synthetic} now`), 'mail alice@example.com now');
  assert.equal(
    cloak.restoreValue({ choices: [{ message: { content: `to ${synthetic}` } }] }).choices[0].message.content,
    'to alice@example.com',
  );
});

test('vaults are request-scoped: one engine cannot restore another engine\'s synthetics', () => {
  const first = createDataCloak(CLOAK_CONFIG);
  const second = createDataCloak(CLOAK_CONFIG);
  const content = 'contact alice@example.com';
  const a = first.cloakPayload({ messages: [{ role: 'user', content }] }).payload.messages[0].content;
  const b = second.cloakPayload({ messages: [{ role: 'user', content }] }).payload.messages[0].content;
  assert.notEqual(a, b, 'independent salts produce different synthetics');
  assert.equal(first.restoreText(b), b, 'the second synthetic is unknown to the first vault');
  assert.equal(second.restoreText(b), content);
});

test('covers Responses input items, tool schema text, metadata, and user', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const payload = {
    model: 'm',
    input: [
      { role: 'user', content: 'mail alice@example.com' },
      { role: 'user', content: [{ type: 'text', text: 'card 4111 1111 1111 1111' }] },
    ],
    metadata: { contact: 'bob@example.com', trace: 'plain-trace' },
    user: 'carol@example.com',
    tools: [{
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Find a customer record.',
        parameters: {
          type: 'object',
          properties: {
            email: { type: 'string', description: 'Customer email', examples: ['dave@example.com'] },
            role: { type: 'string', enum: ['admin', 'user'] },
          },
          required: ['email'],
        },
      },
    }],
  };
  const { payload: cloaked, stats } = cloak.cloakPayload(payload);
  const serialized = JSON.stringify(cloaked);
  for (const original of ['alice@example.com', 'bob@example.com', 'carol@example.com', 'dave@example.com', '4111 1111 1111 1111']) {
    assert.ok(!serialized.includes(original), `${original} is cloaked`);
  }
  assert.equal(cloaked.tools[0].function.name, 'lookup', 'tool name stays structural');
  assert.deepEqual(cloaked.tools[0].function.parameters.properties.role.enum, ['admin', 'user'], 'enum values stay structural');
  assert.deepEqual(cloaked.tools[0].function.parameters.required, ['email'], 'required keys stay structural');
  assert.equal(cloaked.metadata.trace, 'plain-trace');
  assert.ok(stats.count >= 5);
});

test('overlapping detection candidates leave no original behind', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const secret = 'sk-proj-abcdefghijklmnopqrstuvwx';
  const payload = { messages: [{ role: 'user', content: `OPENAI_API_KEY=${secret}` }] };
  const { payload: cloaked, stats } = cloak.cloakPayload(payload);
  assert.ok(stats.count >= 1);
  assert.ok(!cloaked.messages[0].content.includes(secret));
});

test('clean payloads are returned by reference; only changed branches are copied', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const clean = {
    model: 'm',
    messages: [{ role: 'system', content: 'hello' }, { role: 'user', content: 'world' }],
  };
  assert.equal(cloak.cloakPayload(clean).payload, clean, 'clean payload keeps its identity');

  const dirty = {
    model: 'm',
    messages: [{ role: 'system', content: 'hello' }, { role: 'user', content: 'mail alice@example.com' }],
  };
  const result = cloak.cloakPayload(dirty);
  assert.notEqual(result.payload, dirty);
  assert.equal(result.payload.messages[0], dirty.messages[0], 'unchanged message keeps its reference');
  assert.notEqual(result.payload.messages[1], dirty.messages[1], 'changed message is copied');
  assert.equal(result.payload.model, dirty.model);
});

test('repeated strings are scanned once and counted per occurrence', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const messages = Array.from({ length: 10 }, () => ({ role: 'user', content: 'mail alice@example.com' }));
  const result = cloak.cloakPayload({ messages });
  assert.equal(result.stats.count, 10);
  assert.equal(result.stats.categories.pii, 10);
  assert.ok(result.stats.scannedBytes < 100, 'identical strings are scanned once');
  const first = result.payload.messages[0].content;
  for (const message of result.payload.messages) assert.equal(message.content, first);
  assert.ok(!first.includes('alice@example.com'));
});

test('scan limits fail closed', () => {
  const tooLarge = createDataCloak(CLOAK_CONFIG);
  assert.throws(
    () => tooLarge.cloakPayload({ messages: [{ role: 'user', content: 'a'.repeat(1_000_001) }] }),
    (error) => error instanceof DataCloakError && error.code === 'data_cloak_input_too_large' && error.status === 413,
  );

  const overBudget = createDataCloak(CLOAK_CONFIG);
  const messages = Array.from({ length: 5 }, (_, index) => ({
    role: 'user', content: `${'b'.repeat(900_000)}${index}`,
  }));
  assert.throws(
    () => overBudget.cloakPayload({ messages }),
    (error) => error instanceof DataCloakError && error.code === 'data_cloak_scan_limit' && error.status === 413,
  );
});

test('empty vault restore returns the input buffer', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const buffer = Buffer.from('{"ok":true}');
  assert.equal(cloak.restoreJsonBuffer(buffer), buffer);
});

test('cache keys include the policy salt', () => {
  const payload = { model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0 };
  assert.equal(requestCacheKey(1, payload, 'a'), requestCacheKey(1, payload, 'a'));
  assert.notEqual(requestCacheKey(1, payload, 'a'), requestCacheKey(1, payload, 'b'));
});

test('seeded fuzz payloads never leak originals and round-trip', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  let state = 123456789;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const secrets = ['alice@example.com', 'sk-proj-abcdefghijklmnopqrstuvwx', '4111 1111 1111 1111', '198.18.1.2'];
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const messages = [];
    for (let index = 0; index < 5; index += 1) {
      const secret = secrets[Math.floor(random() * secrets.length)];
      messages.push({ role: 'user', content: `text ${iteration}-${index} ${secret}` });
    }
    const payload = { messages };
    const serializedInput = JSON.stringify(payload);
    const { payload: cloaked } = cloak.cloakPayload(payload);
    const serializedOutput = JSON.stringify(cloaked);
    for (const secret of secrets) {
      if (serializedInput.includes(secret)) {
        assert.ok(!serializedOutput.includes(secret), `${secret} must not leak`);
      }
    }
    assert.deepEqual(cloak.restoreValue(cloaked), payload, 'round-trip restore');
  }
});

test('cloak input that exceeds the vault limit fails with a mapped error', () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const messages = [];
  for (let index = 0; index < 2100; index += 1) {
    messages.push({ role: 'user', content: `user${index}@example.com` });
  }
  assert.throws(() => cloak.cloakPayload({ messages }),
    (error) => error instanceof DataCloakError && error.code === 'data_cloak_vault_limit' && error.status === 413);
});
