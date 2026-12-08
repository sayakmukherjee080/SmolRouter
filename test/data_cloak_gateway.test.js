// Native data cloak gateway integration: cache, streaming, admin, and bundles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDataCloak } from '../src/gateway/data_cloak.js';
import { createTestApp, adminLogin } from './helpers/app.js';
import { startStubUpstream, jsonCompletion } from './helpers/upstream.js';
import { exportBundle, importBundle } from '../src/store/configBundle.js';

const CLOAK_CONFIG = { mode: 'cloak', categories: ['secrets', 'credentials', 'pii'] };

// Sends one chat completion through an alias and returns status, headers, and text.
async function complete(baseUrl, raw, { model, content, stream = false, temperature = 0 }) {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content }],
      temperature,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    }),
  });
  return { response, text: await response.text() };
}

// Seeds a model route and a token carrying the data-cloak policy.
function seedCloakedToken(app, upstream, dataCloak, name = 'cloaked', modelOptions = {}) {
  const provider = app.addProvider('stub', upstream.baseUrl);
  const model = app.app.registry.createModel({ name, ...modelOptions });
  app.app.registry.createRoute({
    modelId: model.id, providerId: provider.id, upstreamModel: 'u', inputCostPerM: 1, outputCostPerM: 2,
  });
  const { token, raw } = app.app.registry.createToken({ label: 'client', dataCloak });
  app.app.registry.setTokenModels(token.id, [model.id]);
  return { model, token, raw };
}
test('block mode refuses requests containing sensitive data before upstream spend', async (t) => {
  const upstream = await startStubUpstream((req, res) => jsonCompletion(res));
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, { mode: 'block' }, 'blocked');
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const secret = 'sk-proj-abcdefghijklmnopqrstuvwx';
  const result = await complete(app.baseUrl, raw, { model: 'blocked', content: `use ${secret}` });
  assert.equal(result.response.status, 403);
  assert.equal(result.response.headers.get('x-data-cloak'), 'blocked');
  assert.equal(upstream.state.requests.length, 0, 'no upstream call');
  const body = JSON.parse(result.text);
  assert.equal(body.error.code, 'data_cloak_blocked');
});

test('cloak mode sends synthetics upstream and restores the response', async (t) => {
  const upstream = await startStubUpstream((req, res, record) =>
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  const app = await createTestApp();
  const { model, raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const first = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com' });
  assert.equal(first.response.status, 200);
  assert.equal(first.response.headers.get('x-data-cloak'), 'cloak');
  assert.equal(first.response.headers.get('x-cache'), 'miss');
  const upstreamContent = upstream.state.requests[0].body.messages[0].content;
  assert.ok(!upstreamContent.includes('alice@example.com'), 'original never reaches the provider');
  assert.match(upstreamContent, /@example\.com/);
  assert.match(first.text, /alice@example\.com/, 'original restored for the client');

  const second = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com' });
  assert.equal(second.response.status, 200);
  assert.equal(second.response.headers.get('x-cache'), 'hit');
  assert.equal(second.response.headers.get('x-data-cloak'), 'cloak');
  assert.equal(upstream.state.requests.length, 1, 'restored body served from the cache');
  assert.match(second.text, /alice@example\.com/, 'cached body is restored');

  await app.flush();
  const row = app.db.prepare(
    'SELECT data_cloak_count, data_cloak_categories FROM telemetry WHERE model_id = ? AND status = 200 LIMIT 1',
  ).get(model.id);
  assert.ok(row && row.data_cloak_count >= 1, 'cloak count persisted');
  assert.equal(JSON.parse(row.data_cloak_categories).pii, 1);
});

test('cache-disabled cloak requests reach the upstream every time', async (t) => {
  const upstream = await startStubUpstream((req, res, record) =>
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG, 'cloaked', { cacheEnabled: false });
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com' });
  const second = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com' });
  assert.equal(second.response.headers.get('x-cache'), 'bypass');
  assert.equal(upstream.state.requests.length, 2);
});

test('token cloak policies do not share cache entries', async (t) => {
  const upstream = await startStubUpstream((req, res, record) =>
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  const app = await createTestApp();
  const provider = app.addProvider('stub', upstream.baseUrl);
  const model = app.app.registry.createModel({ name: 'shared' });
  app.app.registry.createRoute({
    modelId: model.id, providerId: provider.id, upstreamModel: 'u', inputCostPerM: 1, outputCostPerM: 2,
  });
  const cloakToken = app.app.registry.createToken({ label: 'cloak', dataCloak: CLOAK_CONFIG });
  const plainToken = app.app.registry.createToken({ label: 'plain' });
  app.app.registry.setTokenModels(cloakToken.token.id, [model.id]);
  app.app.registry.setTokenModels(plainToken.token.id, [model.id]);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const content = 'mail alice@example.com';
  const cloaked = await complete(app.baseUrl, cloakToken.raw, { model: 'shared', content });
  const plain = await complete(app.baseUrl, plainToken.raw, { model: 'shared', content });
  assert.equal(cloaked.response.status, 200);
  assert.equal(plain.response.status, 200);
  assert.equal(upstream.state.requests.length, 2, 'different policies miss independently');
  assert.match(cloaked.text, /alice@example\.com/);
  assert.match(plain.text, /alice@example\.com/);
  assert.notEqual(
    upstream.state.requests[0].body.messages[0].content,
    upstream.state.requests[1].body.messages[0].content,
    'one upstream request was cloaked and the other was not',
  );

  const cloakedAgain = await complete(app.baseUrl, cloakToken.raw, { model: 'shared', content });
  const plainAgain = await complete(app.baseUrl, plainToken.raw, { model: 'shared', content });
  assert.equal(cloakedAgain.response.headers.get('x-cache'), 'hit');
  assert.equal(plainAgain.response.headers.get('x-cache'), 'hit');
  assert.equal(upstream.state.requests.length, 2, 'each policy serves its own cache entry');
});

test('toggling a token policy changes the cache key', async (t) => {
  const upstream = await startStubUpstream((req, res, record) =>
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  const app = await createTestApp();
  const { token, raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const content = 'mail alice@example.com';
  await complete(app.baseUrl, raw, { model: 'cloaked', content });
  const hit = await complete(app.baseUrl, raw, { model: 'cloaked', content });
  assert.equal(hit.response.headers.get('x-cache'), 'hit');

  app.app.registry.updateToken(token.id, { dataCloak: null });
  const afterToggle = await complete(app.baseUrl, raw, { model: 'cloaked', content });
  assert.equal(afterToggle.response.headers.get('x-cache'), 'miss', 'new policy uses a new key');
  assert.equal(upstream.state.requests.length, 2, 'the old entry is not reused');
  assert.match(afterToggle.text, /alice@example\.com/);
});

test('streaming SSE responses restore synthetics across split chunks', async (t) => {
  const upstream = await startStubUpstream((req, res, record) => {
    const received = record.body.messages[0].content;
    const synthetic = received.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    const frames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: synthetic } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const buffer = Buffer.from(frames);
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream');
    res.write(buffer.subarray(0, 12));
    setTimeout(() => {
      res.write(buffer.subarray(12));
      res.end();
    }, 10);
  });
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const result = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com', stream: true });
  assert.equal(result.response.status, 200);
  assert.match(result.text, /data: /);
  const content = result.text.split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice(6)))
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? '')
    .join('');
  assert.equal(content, 'alice@example.com', 'restored inside the SSE delta');
});

test('streaming SSE restores a synthetic split across deltas', async (t) => {
  const upstream = await startStubUpstream((req, res, record) => {
    const received = record.body.messages[0].content;
    const synthetic = received.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    const first = synthetic.slice(0, 5);
    const second = synthetic.slice(5);
    const frames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: first } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: second } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream');
    res.end(frames);
  });
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const result = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com', stream: true });
  assert.equal(result.response.status, 200);
  const content = result.text.split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice(6)))
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? '')
    .join('');
  assert.equal(content, 'alice@example.com');
});

test('streaming SSE restores a synthetic split across tool-call deltas', async (t) => {
  const upstream = await startStubUpstream((req, res, record) => {
    const received = record.body.messages[0].content;
    const synthetic = received.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
    const first = synthetic.slice(0, 5);
    const second = synthetic.slice(5);
    const frames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: `{"email":"${first}` } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: `${second}"}` } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream');
    res.end(frames);
  });
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const result = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'mail alice@example.com', stream: true });
  assert.equal(result.response.status, 200);
  let argumentsText = '';
  for (const line of result.text.split('\n')) {
    if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
    const chunk = JSON.parse(line.slice(6));
    argumentsText += chunk.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '';
  }
  assert.equal(JSON.parse(argumentsText).email, 'alice@example.com');
});

test('SSE restore fails closed on a trailing partial synthetic', async () => {
  const cloak = createDataCloak(CLOAK_CONFIG);
  const { payload } = cloak.cloakPayload({ messages: [{ role: 'user', content: 'mail alice@example.com' }] });
  const synthetic = payload.messages[0].content.match(/[A-Za-z0-9._%+-]+@example\.com/)[0];
  const partial = synthetic.slice(0, Math.max(1, Math.min(8, synthetic.length - 1)));
  const frame = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: partial } }] })}\n\ndata: [DONE]\n\n`;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frame));
      controller.close();
    },
  });
  const reader = stream.pipeThrough(cloak.createSseRestoreStream()).getReader();
  await assert.rejects(async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }, /partial synthetic/);
});

test('concurrent cloaked requests keep vaults isolated', async (t) => {
  const upstream = await startStubUpstream((req, res, record) =>
    jsonCompletion(res, { content: record.body.messages[0].content, usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG, 'concurrent', { cacheEnabled: false });
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const emails = Array.from({ length: 50 }, (_, index) => `user${index}@example.com`);
  const results = await Promise.all(emails.map((email) =>
    complete(app.baseUrl, raw, { model: 'concurrent', content: `mail ${email}` })));
  for (let index = 0; index < results.length; index += 1) {
    assert.equal(results[index].response.status, 200);
    assert.ok(results[index].text.includes(emails[index]), 'own value restored');
    for (let other = 0; other < emails.length; other += 1) {
      if (other === index) continue;
      assert.ok(!results[index].text.includes(emails[other]), 'no other request value');
    }
  }
});

test('unsupported upstream response types fail closed when cloaking', async (t) => {
  const upstream = await startStubUpstream((req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'text/plain');
    res.end('opaque');
  });
  const app = await createTestApp();
  const { raw } = seedCloakedToken(app, upstream, CLOAK_CONFIG);
  await t.after(async () => {
    await app.close();
    await upstream.close();
  });

  const result = await complete(app.baseUrl, raw, { model: 'cloaked', content: 'plain request' });
  assert.equal(result.response.status, 502);
  assert.equal(result.response.headers.get('x-data-cloak'), 'failed');
  assert.equal(JSON.parse(result.text).error.code, 'data_cloak_unsupported_response');
});

test('admin token API accepts and validates data cloak policy', async (t) => {
  const app = await createTestApp();
  await t.after(async () => app.close());
  const session = await adminLogin(app.baseUrl);
  const headers = { 'content-type': 'application/json', cookie: session.cookie, 'x-csrf-token': session.csrf };
  const create = await fetch(`${app.baseUrl}/api/v1/tokens`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      label: 'policy',
      dataCloak: {
        mode: 'cloak',
        categories: ['pii'],
        blockCategories: ['pii'],
        entropy: false,
        entropyThreshold: 5,
        decode: true,
        customRules: [{ name: 'employee', pattern: 'EMP-\\d{6}', group: 'pii' }],
        allowlist: ['alice@example.com'],
      },
    }),
  });
  assert.equal(create.status, 201);
  const created = (await create.json()).data;
  assert.deepEqual(created.dataCloak, {
    mode: 'cloak', categories: ['pii'], blockCategories: ['pii'], entropy: false, entropyThreshold: 5,
    decode: true,
    customRules: [{ name: 'employee', pattern: 'EMP-\\d{6}', group: 'pii', category: 'CUSTOM' }],
    allowlist: ['alice@example.com'],
  });

  const patch = (body) => fetch(`${app.baseUrl}/api/v1/tokens/${created.id}`, {
    method: 'PATCH', headers, body: JSON.stringify(body),
  });

  const subset = await patch({ dataCloak: { mode: 'cloak', categories: ['pii'], blockCategories: ['secrets'] } });
  assert.equal(subset.status, 422);

  const off = await patch({ dataCloak: { mode: 'off' } });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).data.dataCloak, null);
});

test('config bundles preserve the token data cloak policy', async (t) => {
  const app = await createTestApp();
  const fresh = await createTestApp();
  await t.after(async () => {
    await app.close();
    await fresh.close();
  });
  app.app.registry.createToken({
    label: 'cloak-bundle',
    dataCloak: { mode: 'block', categories: ['secrets'], entropyThreshold: 5 },
  });
  importBundle(fresh.app.registry, exportBundle(app.app.registry));
  const imported = fresh.app.registry.listTokens().find((token) => token.label === 'cloak-bundle');
  assert.deepEqual(imported.dataCloak, {
    mode: 'block', categories: ['secrets'], blockCategories: [], entropy: true, entropyThreshold: 5,
    decode: false, customRules: [], allowlist: [],
  });
});

