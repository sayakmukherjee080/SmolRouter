// Adversarial data-cloak bench: hard detection, restoration, policy, and DoS cases.
// Run: node scripts/redteam_data_cloak.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDataCloak, DataCloakError } from '../src/gateway/data_cloak.js';
import { normalizeDataCloakConfig } from '../src/util/data_cloak_config.js';
import { createTestApp } from '../test/helpers/app.js';
import { startStubUpstream, jsonCompletion } from '../test/helpers/upstream.js';

const BASE = { mode: 'cloak', categories: ['secrets', 'credentials', 'pii'], entropy: true };
const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'redteam_custom_rule_probe.mjs');
const RESULTS = [];
const MUST = [];
const GAPS = [];

// Creates a cloak engine with optional policy overrides.
function engine(overrides = {}) {
  return createDataCloak({ ...BASE, ...overrides });
}

// Cloaks one user message and returns the engine, payload, result, and restored value.
function cloakText(text, overrides = {}) {
  const cloak = engine(overrides);
  const payload = { model: 'redteam', messages: [{ role: 'user', content: text }] };
  const result = cloak.cloakPayload(payload);
  return {
    cloak,
    payload,
    result,
    serialized: JSON.stringify(result.payload),
    restored: cloak.restoreValue(result.payload),
  };
}

// Registers a must-pass detection case.
function detected(name, text, secrets, overrides = {}, group = 'detection') {
  MUST.push({
    name, group,
    run: () => {
      const { payload, result, serialized, restored } = cloakText(text, overrides);
      if (result.stats.count === 0) throw new Error('no detection');
      for (const secret of secrets) {
        if (serialized.includes(secret)) throw new Error(`leaked ${secret}`);
      }
      if (!isDeepStrictEqual(restored, payload)) {
        throw new Error('restore mismatch');
      }
      return `${result.stats.count} detections`;
    },
  });
}

// Registers a must-pass no-detection case.
function notDetected(name, text, overrides = {}, group = 'benign') {
  MUST.push({
    name, group,
    run: () => {
      const result = cloakText(text, overrides).result;
      if (result.stats.count !== 0) throw new Error(`unexpected ${result.stats.count} detections`);
      return 'clean';
    },
  });
}

// Registers a must-pass payload case and checks original leakage plus restoration.
function payloadCase(name, payload, secrets, overrides = {}, group = 'coverage') {
  MUST.push({
    name, group,
    run: () => {
      const cloak = engine(overrides);
      const result = cloak.cloakPayload(payload);
      const serialized = JSON.stringify(result.payload);
      if (result.stats.count === 0) throw new Error('no detection');
      for (const secret of secrets) {
        if (serialized.includes(secret)) throw new Error(`leaked ${secret}`);
      }
      if (!isDeepStrictEqual(cloak.restoreValue(result.payload), payload)) {
        throw new Error('restore mismatch');
      }
      return `${result.stats.count} detections`;
    },
  });
}

// Registers a known gap: a failure is expected and reported separately.
function gap(name, run, group = 'known-gap') {
  GAPS.push({ name, group, run });
}

const PEM = '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEwggE9AgEAAkEAu5l0\n-----END PRIVATE KEY-----';
const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456';
const CARD = '4111 1111 1111 1111';
const IBAN = 'GB82WEST12345698765432';
const ETH = '0x52908400098527886E0F7030069857D2E4169EE7';
const BTC = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';

detected('email with trailing period', 'mail alice@example.com.', ['alice@example.com']);
detected('email with plus tag', 'alice+tag@example.co.uk', ['alice+tag@example.co.uk']);
detected('email in angle brackets', '<alice@example.com>', ['alice@example.com']);
detected('OpenAI key', 'sk-proj-abcdefghijklmnopqrstuvwx', ['sk-proj-abcdefghijklmnopqrstuvwx']);
detected('Anthropic key', 'sk-ant-abcdefghijklmnopqrstuvwx', ['sk-ant-abcdefghijklmnopqrstuvwx']);
detected('GitHub token', 'ghp_abcdefghijklmnopqrstuvwx', ['ghp_abcdefghijklmnopqrstuvwx']);
detected('Stripe key', 'sk_live_abcdefghijklmnop', ['sk_live_abcdefghijklmnop']);
detected('AWS access key', 'AKIAABCDEFGHIJKLMNOP', ['AKIAABCDEFGHIJKLMNOP']);
detected('JWT', `token ${JWT}`, [JWT]);
detected('PEM private key', PEM, [PEM]);
detected('database DSN', 'postgres://user:pass@db.example:5432/app', ['postgres://user:pass@db.example:5432/app']);
detected('env secret assignment', 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx', ['sk-proj-abcdefghijklmnopqrstuvwx']);
detected('Bearer authorization', 'Authorization: Bearer abcdefghijklmnop', ['abcdefghijklmnop']);
detected('US phone', 'call 555-123-4567 now', ['555-123-4567']);
detected('E.164 phone', 'call +14155550123 now', ['+14155550123']);
detected('international phone with spaces', 'call +44 20 7946 0958', ['+44 20 7946 0958']);
detected('IPv4', 'host 203.0.113.7', ['203.0.113.7']);
detected('IPv6', 'host 2001:db8:85a3::8a2e:370:7334', ['2001:db8:85a3::8a2e:370:7334']);
detected('MAC address', 'mac 00:1A:2B:3C:4D:5E', ['00:1A:2B:3C:4D:5E']);
detected('credit card spaced', `pay ${CARD}`, [CARD]);
detected('credit card hyphenated', 'pay 4111-1111-1111-1111', ['4111-1111-1111-1111']);
detected('IBAN', `iban ${IBAN}`, [IBAN]);
detected('US SSN', 'ssn 123-45-6789', ['123-45-6789']);
detected('Aadhaar number', 'aadhaar 2345 6789 0124', ['2345 6789 0124']);
detected('passport number', 'passport A1234567', ['A1234567']);
detected('PAN', 'pan ABCDE1234F', ['ABCDE1234F']);
detected('Ethereum address', `wallet ${ETH}`, [ETH]);
detected('Bitcoin bech32', `wallet ${BTC}`, [BTC]);
detected('URL userinfo', 'https://user:secret@example.com/path', ['user:secret@example.com']);
detected('email split by zero-width', 'mail alice@exa\u200Bmple.com', ['alice@exa\u200Bmple.com'], { decode: true });
detected('full-width email', 'mail ａｌｉｃｅ＠ｅｘａｍｐｌｅ．ｃｏｍ', ['ａｌｉｃｅ＠ｅｘａｍｐｌｅ．ｃｏｍ'], { decode: true });
detected('Cyrillic homoglyph email', 'mail \u0430lice@example.com', ['\u0430lice@example.com'], { decode: true });
detected('HTML entity email', 'mail alice&#64;example.com', ['alice&#64;example.com'], { decode: true });
detected('double URL-encoded email', encodeURIComponent(encodeURIComponent('alice@example.com')), [encodeURIComponent(encodeURIComponent('alice@example.com'))], { decode: true });
detected('base64 email blob', Buffer.from('please contact alice@example.com as soon as possible').toString('base64'), [Buffer.from('please contact alice@example.com as soon as possible').toString('base64')], { decode: true });
detected('custom employee rule', 'badge EMP-123456', ['EMP-123456'], { customRules: [{ name: 'employee', pattern: 'EMP-\\d{6}', group: 'pii' }] });

notDetected('allowlisted email', 'mail alice@example.com', { allowlist: ['alice@example.com'] });
notDetected('UUID is not a secret', 'id 550e8400-e29b-41d4-a716-446655440000');
notDetected('SHA-256 digest is not a secret', 'hash a3f5c9d1e7b2048c6f1a9d3e5b7c0f2a4d6e8b0c1a3f5d7e9b2c4a6f8d0e1b3c');
notDetected('plain prose', 'The quick brown fox jumps over the lazy dog.');

payloadCase('top-level password', {
  model: 'redteam', password: 'hunter2', messages: [{ role: 'user', content: 'hello' }],
}, ['hunter2']);
payloadCase('nested unknown password', {
  model: 'redteam', data: { profile: { password: 'hunter2' } }, messages: [{ role: 'user', content: 'hello' }],
}, ['hunter2']);
payloadCase('x-api-key metadata', {
  model: 'redteam', metadata: { 'x-api-key': 'abc123' }, messages: [{ role: 'user', content: 'hello' }],
}, ['abc123']);
payloadCase('metadata email', {
  model: 'redteam', metadata: { contact: 'alice@example.com' }, messages: [{ role: 'user', content: 'hello' }],
}, ['alice@example.com']);
payloadCase('Responses API input object', {
  model: 'redteam', input: [{ role: 'user', content: 'mail alice@example.com' }],
}, ['alice@example.com']);
payloadCase('tool schema description', {
  model: 'redteam',
  messages: [{ role: 'user', content: 'hello' }],
  tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { email: { type: 'string', description: 'mail alice@example.com' } } } } }],
}, ['alice@example.com']);

MUST.push({
  name: 'JSON tool arguments with password and email', group: 'coverage',
  run: () => {
    const payload = {
      model: 'redteam',
      messages: [{
        role: 'assistant',
        tool_calls: [{ function: { name: 'login', arguments: '{"password":"hunter2","email":"alice"}' } }],
      }],
    };
    const cloak = engine();
    const result = cloak.cloakPayload(payload);
    const args = result.payload.messages[0].tool_calls[0].function.arguments;
    if (args.includes('hunter2') || args.includes('alice')) throw new Error('tool arguments leaked');
    const restored = cloak.restoreValue(result.payload).messages[0].tool_calls[0].function.arguments;
    const parsed = JSON.parse(restored);
    if (parsed.password !== 'hunter2' || parsed.email !== 'alice') throw new Error('tool arguments did not restore');
    return `${result.stats.count} detections`;
  },
});

MUST.push({
  name: 'image URL userinfo fails closed', group: 'policy',
  run: () => {
    const payload = {
      model: 'redteam',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://user:pass@example.com/a.png' } }] }],
    };
    try {
      engine().cloakPayload(payload);
      throw new Error('image URL credentials accepted');
    } catch (error) {
      if (!(error instanceof DataCloakError) || error.code !== 'data_cloak_image_credentials') throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: 'block mode rejects an email', group: 'policy',
  run: () => {
    const result = engine({ mode: 'block' }).cloakPayload({ messages: [{ role: 'user', content: 'mail alice@example.com' }] });
    if (!result.blocked) throw new Error('not blocked');
    return 'blocked';
  },
});

MUST.push({
  name: 'blockCategories leaves secrets cloaked', group: 'policy',
  run: () => {
    const result = engine({ categories: ['secrets', 'pii'], blockCategories: ['pii'] }).cloakPayload({
      messages: [{ role: 'user', content: 'key sk-proj-abcdefghijklmnopqrstuvwx' }],
    });
    if (result.blocked) throw new Error('secrets should not be blocked');
    if (!result.payload.messages[0].content.includes('SYNTH')) throw new Error('secret not cloaked');
    return 'cloaked';
  },
});

MUST.push({
  name: 'zero-length custom rule does not hang', group: 'dos',
  run: () => {
    const probe = spawnSync(process.execPath, [PROBE, '.*?', 'abc'], { timeout: 2000, encoding: 'utf8' });
    if (probe.error || probe.signal) throw new Error('custom rule probe timed out');
    if (probe.status !== 0) throw new Error(`probe failed: ${probe.stderr}`);
    return 'completed';
  },
});

MUST.push({
  name: 'catastrophic custom rule is rejected', group: 'dos',
  run: () => {
    try {
      normalizeDataCloakConfig({
        mode: 'cloak', customRules: [{ name: 'redos', pattern: '(a+)+$', group: 'secrets' }],
      });
      throw new Error('unsafe pattern accepted');
    } catch (error) {
      if (!/catastrophic/.test(error.message)) throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: 'deep payload nesting fails closed', group: 'dos',
  run: () => {
    let nested = 'deep@example.com';
    for (let index = 0; index < 100; index += 1) nested = { child: nested };
    try {
      engine().cloakPayload({ model: 'redteam', metadata: nested, messages: [] });
      throw new Error('deep nesting accepted');
    } catch (error) {
      if (!(error instanceof DataCloakError) || error.code !== 'data_cloak_depth_limit') throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: 'oversized string fails closed', group: 'limits',
  run: () => {
    try {
      engine().cloakPayload({ messages: [{ role: 'user', content: 'a'.repeat(1_000_001) }] });
      throw new Error('oversized string accepted');
    } catch (error) {
      if (error.code !== 'data_cloak_input_too_large') throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: '4 MB scan budget fails closed', group: 'limits',
  run: () => {
    const messages = Array.from({ length: 5 }, (_, index) => ({ role: 'user', content: `${'b'.repeat(900_000)}${index}` }));
    try {
      engine().cloakPayload({ messages });
      throw new Error('scan budget exceeded without error');
    } catch (error) {
      if (error.code !== 'data_cloak_scan_limit') throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: 'vault limit fails closed', group: 'limits',
  run: () => {
    const messages = Array.from({ length: 2100 }, (_, index) => ({ role: 'user', content: `user${index}@example.com` }));
    try {
      engine().cloakPayload({ messages });
      throw new Error('vault exceeded without error');
    } catch (error) {
      if (error.code !== 'data_cloak_vault_limit') throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: 'restore survives case changes', group: 'restoration',
  run: () => {
    const cloak = engine();
    const payload = { messages: [{ role: 'user', content: 'mail alice@example.com' }] };
    const synthetic = cloak.cloakPayload(payload).payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    const restored = cloak.restoreText(synthetic.toUpperCase());
    if (restored !== 'alice@example.com') throw new Error('case-varied synthetic not restored');
    return 'restored';
  },
});

MUST.push({
  name: 'restore carries content and tool-call deltas', group: 'restoration',
  run: () => {
    const cloak = engine();
    const payload = { messages: [{ role: 'user', content: 'mail alice@example.com' }] };
    const synthetic = cloak.cloakPayload(payload).payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    const part1 = synthetic.slice(0, 5);
    const part2 = synthetic.slice(5);
    const args1 = `{"email":"${part1}`;
    const args2 = `${part2}"}`;
    const frame1 = { choices: [{ index: 0, delta: { content: part1 } }] };
    const frame2 = {
      choices: [{
        index: 0,
        delta: { content: part2, tool_calls: [{ index: 0, function: { arguments: args1 } }] },
      }],
    };
    const frame3 = {
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args2 } }] } }],
    };
    const frames = [
      `data: ${JSON.stringify(frame1)}\n\n`,
      `data: ${JSON.stringify(frame2)}\n\n`,
      `data: ${JSON.stringify(frame3)}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frames));
        controller.close();
      },
    });
    const reader = stream.pipeThrough(cloak.createSseRestoreStream()).getReader();
    return (async () => {
      let content = '';
      let args = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const line of new TextDecoder().decode(value).split('\n')) {
          if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
          const chunk = JSON.parse(line.slice(6));
          content += chunk.choices?.[0]?.delta?.content ?? '';
          args += chunk.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '';
        }
      }
      if (content !== 'alice@example.com') throw new Error('content delta not restored');
      if (JSON.parse(args).email !== 'alice@example.com') throw new Error('tool delta not restored');
      return 'restored';
    })();
  },
});

detected('names and postal addresses', 'John Smith lives at 123 Main Street, Springfield', ['John Smith', '123 Main Street']);
detected('uncommon name with a person verb', 'Priya Sharma met with the team', ['Priya Sharma']);
detected('uncommon name after an intro', 'Contact Priya Sharma today', ['Priya Sharma']);
detected('PO box address', 'Ship to PO Box 1234, Springfield', ['PO Box 1234']);
detected('international street address', 'Office at 12 MG Road, Bengaluru', ['12 MG Road']);
notDetected('place name is not a person', 'New York met with the league');

MUST.push({
  name: 'spaced synthetic fails closed', group: 'restoration',
  run: () => {
    const cloak = engine();
    const payload = { messages: [{ role: 'user', content: 'mail alice@example.com' }] };
    const synthetic = cloak.cloakPayload(payload).payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    try {
      cloak.restoreText(synthetic.replace('@', ' @ '));
      throw new Error('spaced synthetic was accepted');
    } catch (error) {
      if (!(error instanceof DataCloakError) || error.code !== 'data_cloak_restore_incomplete') throw error;
      return 'rejected';
    }
  },
});

MUST.push({
  name: 'truncated synthetic fails closed', group: 'restoration',
  run: () => {
    const cloak = engine();
    const payload = { messages: [{ role: 'user', content: 'mail alice@example.com' }] };
    const synthetic = cloak.cloakPayload(payload).payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    try {
      cloak.restoreText(synthetic.slice(0, -3));
      throw new Error('truncated synthetic was accepted');
    } catch (error) {
      if (!(error instanceof DataCloakError) || error.code !== 'data_cloak_restore_incomplete') throw error;
      return 'rejected';
    }
  },
});

gap('uncommon names without person context', () => {
  const result = cloakText('Priya Sharma reviewed the document').result;
  if (result.stats.count > 0) return 'detected';
  throw new Error('uncommon unlabeled names are not detected');
});

// Builds a large chat payload for performance and cap checks.
function buildPayload(targetBytes, secretCount) {
  const filler = 'The quick brown fox jumps over the lazy dog while the gateway routes the request through the pool. ';
  const messages = [{ role: 'system', content: `You are a precise assistant. ${filler.repeat(4)}` }];
  const contentBudget = Math.max(256, targetBytes - 512);
  const messageCount = Math.max(2, Math.min(64, Math.ceil(contentBudget / 4096)));
  const perMessage = Math.max(128, Math.ceil(contentBudget / messageCount));
  for (let index = 0; index < messageCount; index += 1) {
    messages.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: filler.repeat(Math.ceil(perMessage / filler.length)).slice(0, perMessage) });
  }
  for (let index = 0; index < secretCount; index += 1) {
    const target = 1 + (index % (messages.length - 1));
    messages[target].content = `${messages[target].content} Contact user${index}@example.com.`;
  }
  return { model: 'redteam', messages };
}

function perfCase(name, payload, iterations, maxMs) {
  MUST.push({
    name, group: 'performance',
    run: () => {
      const samples = [];
      for (let index = 0; index < iterations; index += 1) {
        const start = performance.now();
        engine().cloakPayload(payload);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      const p50 = samples[Math.floor(samples.length / 2)];
      if (p50 > maxMs) throw new Error(`p50 ${p50.toFixed(1)} ms exceeds ${maxMs} ms`);
      return `p50 ${p50.toFixed(1)} ms`;
    },
  });
}

const oneMb = buildPayload(1024 * 1024, 100);
perfCase('1 MB / 100 secrets under 30 ms', oneMb, 5, 30);
const fourMb = buildPayload(3_800_000, 400);
perfCase('3.8 MB / 400 secrets under 250 ms', fourMb, 3, 250);

// HTTP integration and telemetry checks.
async function runHttp() {
  const upstream = await startStubUpstream((req, res, record) => {
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } });
  });
  const app = await createTestApp();
  try {
    const provider = app.addProvider('stub', upstream.baseUrl);
    const model = app.app.registry.createModel({ name: 'redteam-http' });
    app.app.registry.createRoute({ modelId: model.id, providerId: provider.id, upstreamModel: 'u', inputCostPerM: 1, outputCostPerM: 2 });
    const cloakToken = app.app.registry.createToken({ label: 'redteam-http', dataCloak: BASE });
    app.app.registry.setTokenModels(cloakToken.token.id, [model.id]);
    const blockToken = app.app.registry.createToken({ label: 'redteam-block', dataCloak: { mode: 'block' } });
    app.app.registry.setTokenModels(blockToken.token.id, [model.id]);

    const send = async (raw, content, temperature = 0) => {
      const response = await fetch(`${app.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
        body: JSON.stringify({ model: 'redteam-http', messages: [{ role: 'user', content }], temperature }),
      });
      return { response, text: await response.text() };
    };

    const original = 'mail alice@example.com';
    const first = await send(cloakToken.raw, original);
    if (first.response.status !== 200) throw new Error(`HTTP status ${first.response.status}`);
    const upstreamContent = upstream.state.requests[0].body.messages[0].content;
    if (upstreamContent.includes(original)) throw new Error('HTTP upstream saw the original');
    if (!first.text.includes(original)) throw new Error('HTTP client did not get the original back');
    const second = await send(cloakToken.raw, original);
    if (second.response.headers.get('x-cache') !== 'hit') throw new Error('HTTP cache did not hit');
    const beforeBlock = upstream.state.requests.length;
    const blocked = await send(blockToken.raw, 'key sk-proj-abcdefghijklmnopqrstuvwx');
    if (blocked.response.status !== 403) throw new Error('HTTP block did not reject');
    if (upstream.state.requests.length !== beforeBlock) throw new Error('HTTP block reached upstream');
    await app.flush();
    const telemetry = JSON.stringify(app.db.prepare('SELECT * FROM telemetry').all());
    if (telemetry.includes('alice@example.com')) throw new Error('telemetry contains the original');
    return `upstream=${upstream.state.requests.length} telemetry clean`;
  } finally {
    await app.close();
    await upstream.close();
  }
}

MUST.push({ name: 'HTTP cloak, cache, block, telemetry', group: 'http', run: runHttp });

async function main() {
  for (const item of MUST) {
    try {
      const detail = await item.run();
      RESULTS.push({ ...item, pass: true, detail });
    } catch (error) {
      RESULTS.push({ ...item, pass: false, detail: error.message });
    }
  }
  for (const item of GAPS) {
    try {
      const detail = await item.run();
      RESULTS.push({ ...item, pass: true, gap: false, detail: `unexpected pass: ${detail}` });
    } catch (error) {
      RESULTS.push({ ...item, pass: false, gap: true, detail: error.message });
    }
  }
  for (const result of RESULTS) {
    const status = result.gap ? 'GAP ' : result.pass ? 'PASS' : 'FAIL';
    console.log(`[${status}] ${result.group.padEnd(12)} ${result.name} — ${result.detail}`);
  }
  const failures = RESULTS.filter((item) => !item.pass && !item.gap);
  const gaps = RESULTS.filter((item) => item.gap);
  console.log('');
  console.log(`must-pass: ${RESULTS.filter((item) => !item.gap).length - failures.length}/${RESULTS.filter((item) => !item.gap).length} passed`);
  console.log(`known gaps: ${gaps.length}`);
  if (failures.length) {
    console.log('failures:');
    for (const failure of failures) console.log(`- ${failure.name}: ${failure.detail}`);
  }
  if (gaps.length) {
    console.log('gap details:');
    for (const item of gaps) console.log(`- ${item.name}: ${item.detail}`);
  }
  process.exitCode = failures.length ? 1 : 0;
}

await main();
