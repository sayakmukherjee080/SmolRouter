// Seeded chaos test for the data cloak engine, SSE restoration, and HTTP isolation.
// Run: node scripts/chaos_data_cloak.mjs [seed]
import { isDeepStrictEqual } from 'node:util';
import { createDataCloak, DataCloakError } from '../src/gateway/data_cloak.js';
import { sensitiveKeyPolicy } from '../src/gateway/data_cloak_keys.js';
import { createTestApp } from '../test/helpers/app.js';
import { startStubUpstream, jsonCompletion } from '../test/helpers/upstream.js';

const BASE = { mode: 'cloak', categories: ['secrets', 'credentials', 'pii'], entropy: true };
const FILLER = 'The quick brown fox jumps over the lazy dog while the gateway routes the request. ';
const SEED = Number(process.argv[2] ?? 20261208) >>> 0;

let state = SEED;
function random() {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 4294967296;
}
function int(max) {
  return Math.floor(random() * max);
}
function pick(items) {
  return items[int(items.length)];
}

const SECRETS = [
  { value: 'alice@example.com', group: 'pii' },
  { value: 'sk-proj-abcdefghijklmnopqrstuvwx', group: 'secrets' },
  { value: '4111 1111 1111 1111', group: 'pii' },
  { value: 'GB82WEST12345698765432', group: 'pii' },
  { value: '123-45-6789', group: 'pii' },
  { value: '+14155550123', group: 'pii' },
  { value: '203.0.113.7', group: 'pii' },
  { value: '2001:db8:85a3::8a2e:370:7334', group: 'pii' },
  { value: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456', group: 'secrets' },
  { value: 'postgres://user:pass@db.example:5432/app', group: 'credentials' },
  { value: 'John Smith', group: 'pii' },
  { value: '123 Main Street, Springfield', group: 'pii' },
  { value: '2345 6789 0124', group: 'pii' },
  { value: 'passport A1234567', group: 'pii' },
  { value: 'https://user:secret@example.com/path', group: 'credentials' },
  { value: '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEwggE9AgEAAkEAu5l0\n-----END PRIVATE KEY-----', group: 'secrets' },
];

const SENSITIVE_KEYS = ['password', 'api_key', 'email', 'full_name', 'address', 'ssn', 'token'];

// Builds a random payload and returns the secrets it contains.
function buildPayload() {
  const used = new Map();
  const secrets = [];
  const use = (group = null) => {
    const item = pick(SECRETS);
    const effective = group ?? item.group;
    let entry = used.get(item.value);
    if (!entry) {
      entry = { value: item.value, groups: new Set() };
      used.set(item.value, entry);
      secrets.push(entry);
    }
    entry.groups.add(effective);
    return item.value;
  };
  const useUnder = (key) => use(sensitiveKeyPolicy(key)?.group ?? 'pii');
  const messages = [];
  for (let index = 0; index < 1 + int(4); index += 1) {
    const secret = use();
    const content = random() < 0.5
      ? `${FILLER}${secret}${FILLER}`
      : [{ type: 'text', text: `${FILLER}${secret}` }];
    messages.push({ role: index % 2 === 0 ? 'user' : 'assistant', content });
  }
  if (random() < 0.4) {
    const key = pick(SENSITIVE_KEYS);
    messages.push({
      role: 'assistant',
      tool_calls: [{
        function: {
          name: 'lookup',
          arguments: { [key]: useUnder(key) },
        },
      }],
    });
  }
  const payload = { model: 'chaos', messages };
  if (random() < 0.6) {
    const key = pick(SENSITIVE_KEYS);
    payload.metadata = {
      contact: use(),
      nested: { [key]: useUnder(key) },
    };
  }
  if (random() < 0.3) payload.data = { password: useUnder('password') };
  if (random() < 0.3) payload.user = use();
  if (random() < 0.3) payload.input = [{ role: 'user', content: `${use()}` }];
  if (random() < 0.3) {
    payload.tools = [{
      type: 'function',
      function: {
        name: 'lookup',
        description: `Look up ${use()}`,
        parameters: {
          type: 'object',
          properties: { email: { type: 'string', description: `Mail ${use()}` } },
        },
      },
    }];
  }
  if (random() < 0.2) payload.instructions = `Use ${use()}`;
  if (random() < 0.15) {
    let nested = { value: use() };
    for (let index = 0; index < 40; index += 1) nested = { child: nested };
    payload.metadata = nested;
  }
  return { payload, secrets };
}

// Builds a random cloak policy.
function buildPolicy() {
  const mode = random() < 0.2 ? 'block' : 'cloak';
  const blockCategories = random() < 0.3 ? [pick(['secrets', 'credentials', 'pii'])] : [];
  return {
    ...BASE,
    mode,
    blockCategories,
    entropy: random() < 0.7,
    decode: random() < 0.5,
  };
}

// Runs randomized engine cases and checks leak, restore, and block invariants.
function runEngineChaos(iterations = 200) {
  const failures = [];
  let failClosed = 0;
  for (let index = 0; index < iterations; index += 1) {
    const { payload, secrets } = buildPayload();
    const policy = buildPolicy();
    const cloak = createDataCloak(policy);
    let result;
    try {
      result = cloak.cloakPayload(payload);
    } catch (error) {
      if (error instanceof DataCloakError) {
        failClosed += 1;
        continue;
      }
      failures.push({ index, error: error.message });
      continue;
    }
    const groups = new Set(secrets.flatMap((item) => [...item.groups]));
    const blockedExpected = policy.mode === 'block'
      || policy.blockCategories.some((group) => groups.has(group));
    if (result.blocked !== blockedExpected) {
      failures.push({
        index,
        error: `blocked=${result.blocked} expected=${blockedExpected} detected=${JSON.stringify(result.stats?.categories)} secrets=${JSON.stringify(secrets.map((item) => [...item.groups]))}`,
      });
      if (result.blocked) continue;
    }
    if (result.blocked) continue;
    const serialized = JSON.stringify(result.payload);
    for (const secret of secrets) {
      if (serialized.includes(secret.value)) {
        failures.push({ index, error: `leaked ${secret.value.slice(0, 40)}` });
        break;
      }
    }
    try {
      const restored = cloak.restoreValue(result.payload);
      if (!isDeepStrictEqual(restored, payload)) {
        failures.push({ index, error: 'restore mismatch' });
      }
    } catch (error) {
      if (error instanceof DataCloakError) failClosed += 1;
      else failures.push({ index, error: `restore threw ${error.message}` });
    }
    if (failures.length > 20) break;
  }
  return { failures, failClosed };
}

// Creates an SSE frame string for one content part.
function sseFrame(content) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
}

// Runs randomized split-synthetic SSE cases.
async function runSseChaos(iterations = 20) {
  const failures = [];
  for (let index = 0; index < iterations; index += 1) {
    const cloak = createDataCloak(BASE);
    const payload = { messages: [{ role: 'user', content: 'mail alice@example.com' }] };
    const synthetic = cloak.cloakPayload(payload).payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    const cut1 = 1 + int(synthetic.length - 2);
    const cut2 = cut1 + 1 + int(synthetic.length - cut1 - 1);
    const content = `prefix ${synthetic.slice(0, cut1)}${synthetic.slice(cut1, cut2)}${synthetic.slice(cut2)} suffix`;
    const frames = `${sseFrame(content.slice(0, 7))}${sseFrame(content.slice(7, 15))}${sseFrame(content.slice(15))}data: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(frames);
    const parts = [];
    let offset = 0;
    while (offset < bytes.length) {
      const size = 1 + int(17);
      parts.push(bytes.slice(offset, offset + size));
      offset += size;
    }
    const stream = new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
    try {
      const reader = stream.pipeThrough(cloak.createSseRestoreStream()).getReader();
      let text = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      let restored = '';
      for (const line of text.split('\n')) {
        if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
        restored += JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? '';
      }
      const expected = content.replace(synthetic, 'alice@example.com');
      if (restored !== expected) {
        failures.push({ index, error: 'SSE split content not restored' });
      }
    } catch (error) {
      if (!(error instanceof DataCloakError)) failures.push({ index, error: error.message });
    }
  }
  return { failures };
}

// Runs concurrent HTTP requests across cloak and block tokens.
async function runHttpChaos() {
  const upstream = await startStubUpstream((req, res, record) =>
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  const app = await createTestApp();
  const failures = [];
  try {
    const provider = app.addProvider('stub', upstream.baseUrl);
    const model = app.app.registry.createModel({ name: 'chaos-http' });
    app.app.registry.createRoute({ modelId: model.id, providerId: provider.id, upstreamModel: 'u', inputCostPerM: 1, outputCostPerM: 2 });
    const cloakA = app.app.registry.createToken({ label: 'chaos-a', dataCloak: BASE });
    const cloakB = app.app.registry.createToken({ label: 'chaos-b', dataCloak: BASE });
    const block = app.app.registry.createToken({ label: 'chaos-block', dataCloak: { mode: 'block' } });
    for (const token of [cloakA.token, cloakB.token, block.token]) {
      app.app.registry.setTokenModels(token.id, [model.id]);
    }
    const send = async (raw, content) => {
      const response = await fetch(`${app.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
        body: JSON.stringify({ model: 'chaos-http', messages: [{ role: 'user', content }], temperature: 0 }),
      });
      return { response, text: await response.text() };
    };
    const emails = Array.from({ length: 20 }, (_, index) => `chaos${index}@example.com`);
    const results = await Promise.all(emails.map((email, index) =>
      send(index % 2 === 0 ? cloakA.raw : cloakB.raw, `mail ${email}`)));
    for (let index = 0; index < results.length; index += 1) {
      if (results[index].response.status !== 200) {
        failures.push({ index, error: `status ${results[index].response.status}` });
        continue;
      }
      if (!results[index].text.includes(emails[index])) failures.push({ index, error: 'own email missing' });
      for (let other = 0; other < emails.length; other += 1) {
        if (other !== index && results[index].text.includes(emails[other])) {
          failures.push({ index, error: 'another request email leaked' });
        }
      }
    }
    const upstreamText = JSON.stringify(upstream.state.requests.map((request) => request.raw));
    for (const email of emails) {
      if (upstreamText.includes(email)) failures.push({ index: -1, error: `upstream saw ${email}` });
    }
    await send(cloakA.raw, 'mail cache@example.com');
    const second = await send(cloakA.raw, 'mail cache@example.com');
    if (second.response.headers.get('x-cache') !== 'hit') failures.push({ index: -2, error: 'cache did not hit' });
    const beforeBlock = upstream.state.requests.length;
    const blocked = await send(block.raw, 'key sk-proj-abcdefghijklmnopqrstuvwx');
    if (blocked.response.status !== 403) failures.push({ index: -3, error: 'block did not reject' });
    if (upstream.state.requests.length !== beforeBlock) failures.push({ index: -4, error: 'block reached upstream' });
    await app.flush();
    const telemetry = JSON.stringify(app.db.prepare('SELECT * FROM telemetry').all());
    for (const email of emails) {
      if (telemetry.includes(email)) failures.push({ index: -5, error: 'telemetry contains an email' });
    }
    return { failures, requests: upstream.state.requests.length };
  } finally {
    await app.close();
    await upstream.close();
  }
}

const engine = runEngineChaos();
const sse = await runSseChaos();
const http = await runHttpChaos();
const failures = [...engine.failures, ...sse.failures, ...http.failures];
console.log(`chaos seed ${SEED}`);
console.log(`engine: fail-closed ${engine.failClosed}, failures ${engine.failures.length}`);
console.log(`sse: failures ${sse.failures.length}`);
console.log(`http: failures ${http.failures.length}, upstream requests ${http.requests}`);
for (const failure of failures.slice(0, 20)) console.log(`- [${failure.index}] ${failure.error}`);
process.exitCode = failures.length ? 1 : 0;
