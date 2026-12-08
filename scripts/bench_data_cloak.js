// Benchmarks the native data cloak hot paths and the end-to-end gateway overhead.
// Usage: node scripts/bench_data_cloak.js
import { performance } from 'node:perf_hooks';
import { createDataCloak } from '../src/gateway/data_cloak.js';
import { createTestApp } from '../test/helpers/app.js';
import { startStubUpstream, jsonCompletion } from '../test/helpers/upstream.js';

const CONFIG = { mode: 'cloak', categories: ['secrets', 'credentials', 'pii'], entropy: true };
const NO_ENTROPY = { ...CONFIG, entropy: false };
const SIZES = [1024, 10 * 1024, 100 * 1024, 1024 * 1024];
const SECRET_COUNTS = [0, 1, 10, 100];
const FILLER = 'The quick brown fox jumps over the lazy dog while the gateway routes the request through the pool. ';

// Builds a realistic chat payload close to the target byte size with the requested secret count.
function buildPayload(targetBytes, secretCount) {
  const messages = [{ role: 'system', content: `You are a precise assistant. ${FILLER.repeat(4)}` }];
  const contentBudget = Math.max(256, targetBytes - 512);
  const messageCount = Math.max(2, Math.min(64, Math.ceil(contentBudget / 4096)));
  const perMessage = Math.max(128, Math.ceil(contentBudget / messageCount));
  for (let index = 0; index < messageCount; index += 1) {
    const content = FILLER.repeat(Math.ceil(perMessage / FILLER.length)).slice(0, perMessage);
    messages.push({ role: index % 2 === 0 ? 'user' : 'assistant', content });
  }
  for (let index = 0; index < secretCount; index += 1) {
    const target = 1 + (index % (messages.length - 1));
    messages[target].content = `${messages[target].content} Contact user${index}@example.com.`;
  }
  return {
    model: 'bench',
    temperature: 0,
    messages,
    tools: [{
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Look up a customer record by email.',
        parameters: {
          type: 'object',
          properties: { email: { type: 'string', description: 'Customer email address' } },
          required: ['email'],
        },
      },
    }],
  };
}

// Returns p50, p95, mean, min, and max for a sample set.
function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (percentile) => sorted[Math.min(sorted.length - 1, Math.floor(percentile * sorted.length))];
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return { p50: at(0.5), p95: at(0.95), mean, min: sorted[0], max: sorted[sorted.length - 1] };
}

// Formats a millisecond value for the terminal table.
function fmt(value) {
  return value >= 10 ? value.toFixed(1) : value.toFixed(2);
}

// Formats a throughput value in megabytes per second.
function fmtRate(bytes, ms) {
  return (bytes / (ms * 1000)).toFixed(1);
}

// Formats a byte count for the terminal table.
function bytesLabel(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

// Measures a synchronous function after warmup.
function run(fn, iterations, warmup = 5) {
  for (let index = 0; index < warmup; index += 1) fn();
  const samples = [];
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return summarize(samples);
}

// Measures an asynchronous function after warmup.
async function runAsync(fn, iterations, warmup = 3) {
  for (let index = 0; index < warmup; index += 1) await fn();
  const samples = [];
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  return summarize(samples);
}

// Prints a Markdown table with aligned columns.
function printTable(headers, rows) {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index]).length)));
  const line = (cells) => `| ${cells.map((cell, index) => String(cell).padEnd(widths[index])).join(' | ')} |`;
  console.log(line(headers));
  console.log(`| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`);
  for (const row of rows) console.log(line(row));
}

// Builds SSE frames, optionally embedding a synthetic in every tenth delta.
function buildSseFrames(synthetic, frameCount) {
  const frames = [];
  for (let index = 0; index < frameCount; index += 1) {
    const content = synthetic && index % 10 === 0 ? `Contact ${synthetic}` : FILLER.slice(0, 48);
    frames.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`);
  }
  frames.push('data: [DONE]\n\n');
  return frames;
}

// Pipes frames through the SSE restore transform and drains the output.
async function runSse(engine, frames) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  const reader = stream.pipeThrough(engine.createSseRestoreStream()).getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
  }
  return bytes;
}

// Measures end-to-end gateway latency for plain and cloaked models with cache disabled.
async function runEndToEnd() {
  const upstream = await startStubUpstream((req, res, record) => {
    const content = record.body?.messages?.at(-1)?.content ?? 'ok';
    jsonCompletion(res, { content, usage: { prompt_tokens: 20, completion_tokens: 10 } });
  });
  const app = await createTestApp({ env: { TELEMETRY_FLUSH_MS: '60000', LOG_LEVEL: 'error' } });
  try {
    const provider = app.addProvider('stub', upstream.baseUrl);
    const model = app.app.registry.createModel({ name: 'bench', cacheEnabled: false });
    app.app.registry.createRoute({
      modelId: model.id, providerId: provider.id, upstreamModel: 'u', inputCostPerM: 1, outputCostPerM: 2,
    });
    const plainToken = app.app.registry.createToken({ label: 'plain' });
    app.app.registry.setTokenModels(plainToken.token.id, [model.id]);
    const cloakToken = app.app.registry.createToken({ label: 'cloak', dataCloak: CONFIG });
    app.app.registry.setTokenModels(cloakToken.token.id, [model.id]);
    const secretContent = `${FILLER.repeat(12)} Contact user42@example.com.`;
    const cleanContent = FILLER.repeat(12);
    const one = async (content, raw) => {
      const response = await fetch(`${app.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
        body: JSON.stringify({ model: 'bench', messages: [{ role: 'user', content }], temperature: 0 }),
      });
      if (response.status !== 200) throw new Error(`status ${response.status} ${await response.text()}`);
      await response.arrayBuffer();
    };
    const scenarios = [
      ['plain, no cloak', () => one(secretContent, plainToken.raw)],
      ['cloak, clean', () => one(cleanContent, cloakToken.raw)],
      ['cloak, 1 secret', () => one(secretContent, cloakToken.raw)],
    ];
    const samples = new Map(scenarios.map(([label]) => [label, []]));
    for (let index = 0; index < 10; index += 1) {
      for (const [, fn] of scenarios) await fn();
    }
    for (let index = 0; index < 100; index += 1) {
      for (const [label, fn] of scenarios) {
        const start = performance.now();
        await fn();
        samples.get(label).push(performance.now() - start);
      }
    }
    return scenarios.map(([label]) => {
      const result = summarize(samples.get(label));
      return [label, fmt(result.p50), fmt(result.p95), fmt(result.mean)];
    });
  } finally {
    await app.close();
    await upstream.close();
  }
}

// Runs every benchmark and prints the baseline report.
async function main() {
  console.log(`Data cloak baseline — Node ${process.versions.node} ${process.platform}/${process.arch}`);
  console.log(`Date: ${new Date().toISOString()}`);
  console.log('');

  const requestRows = [];
  for (const target of SIZES) {
    for (const secretCount of SECRET_COUNTS) {
      const payload = buildPayload(target, secretCount);
      const bytes = Buffer.byteLength(JSON.stringify(payload));
      const iterations = target >= 1024 * 1024 ? 15 : target >= 100 * 1024 ? 40 : target >= 10 * 1024 ? 120 : 250;
      const clone = run(() => structuredClone(payload), iterations);
      const cloakOn = run(() => createDataCloak(CONFIG).cloakPayload(payload), iterations);
      const cloakOff = run(() => createDataCloak(NO_ENTROPY).cloakPayload(payload), iterations);
      const detected = createDataCloak(CONFIG).cloakPayload(payload).stats.count;
      if (detected < secretCount) {
        console.warn(`warning: detected ${detected} of ${secretCount} secrets at ${bytesLabel(bytes)}`);
      }
      requestRows.push([
        bytesLabel(target), secretCount, bytes,
        fmt(clone.p50), fmt(cloakOn.p50), fmt(cloakOn.p95), fmt(cloakOff.p50), detected,
      ]);
    }
  }
  console.log('## Request-side cloak (ms)');
  printTable(
    ['Target', 'Secrets', 'Bytes', 'Clone p50', 'Cloak on p50', 'Cloak on p95', 'Cloak off p50', 'Detected'],
    requestRows,
  );
  console.log('');

  const restoreRows = [];
  for (const target of [10 * 1024, 100 * 1024]) {
    const payload = buildPayload(target, 10);
    const cloak = createDataCloak(CONFIG);
    const { payload: cloaked } = cloak.cloakPayload(payload);
    const content = cloaked.messages
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .join('\n');
    const body = Buffer.from(JSON.stringify({
      id: 'chatcmpl-bench',
      choices: [{ index: 0, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }));
    const empty = createDataCloak(CONFIG);
    const iterations = target >= 100 * 1024 ? 40 : 100;
    const restored = run(() => cloak.restoreJsonBuffer(body), iterations);
    const emptyRestore = run(() => empty.restoreJsonBuffer(body), iterations);
    restoreRows.push([
      bytesLabel(target), bytesLabel(body.length),
      fmt(restored.p50), fmt(restored.p95), fmt(emptyRestore.p50),
    ]);
  }
  console.log('## Buffered JSON restore (ms)');
  printTable(['Payload', 'Response', 'Restore p50', 'Restore p95', 'Empty vault p50'], restoreRows);
  console.log('');

  const payload = buildPayload(10 * 1024, 10);
  const sseEngine = createDataCloak(CONFIG);
  const { payload: sseCloaked } = sseEngine.cloakPayload(payload);
  const synthetic = sseCloaked.messages
    .map((message) => (typeof message.content === 'string' ? message.content : ''))
    .join(' ')
    .match(/[A-Za-z0-9._%+-]+@example\.com/)?.[0] ?? null;
  const cloakedFrames = buildSseFrames(synthetic, 500);
  const cleanFrames = buildSseFrames(null, 500);
  const cleanEngine = createDataCloak(CONFIG);
  await runSse(sseEngine, cloakedFrames);
  const cloakedSse = await runAsync(() => runSse(sseEngine, cloakedFrames), 30, 3);
  const cleanSse = await runAsync(() => runSse(cleanEngine, cleanFrames), 30, 3);
  const frameBytes = cloakedFrames.reduce((sum, frame) => sum + Buffer.byteLength(frame), 0);
  console.log('## SSE restore (500 frames)');
  printTable(['Case', 'p50', 'p95', 'MB/s'], [
    ['10% synthetic', fmt(cloakedSse.p50), fmt(cloakedSse.p95), fmtRate(frameBytes, cloakedSse.p50)],
    ['clean', fmt(cleanSse.p50), fmt(cleanSse.p95), fmtRate(frameBytes, cleanSse.p50)],
  ]);
  console.log('');

  const endToEndRows = await runEndToEnd();
  console.log('## End-to-end gateway, cache disabled, stub upstream RTT included (ms)');
  printTable(['Path', 'p50', 'p95', 'mean'], endToEndRows);
}

await main();
