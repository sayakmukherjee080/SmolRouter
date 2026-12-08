// In-memory Prometheus counters and renderer for the gateway.
import { isRouteAvailable } from './balance.js';

// Escapes a Prometheus label value.
function escapeLabel(value) {
  return String(value ?? '')
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
}

// Serializes labels into the Prometheus text format.
function labelText(labels) {
  const entries = Object.entries(labels).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) return '';
  const parts = entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`);
  return `{${parts.join(',')}}`;
}

const HISTOGRAM_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

export function createMetrics() {
  const startedAt = Date.now();
  const counters = new Map();
  const histograms = new Map();

  // Adds a value to a counter series.
  function increment(name, labels, value = 1) {
    if (!value) return;
    const canonical = `${name}${labelText(labels)}`;
    counters.set(canonical, (counters.get(canonical) || 0) + value);
  }

  // Observes a value in a cumulative histogram.
  function observe(name, labels, value) {
    const canonical = `${name}${labelText(labels)}`;
    let histogram = histograms.get(canonical);
    if (!histogram) {
      histogram = {
        name, labels, count: 0, sum: 0, buckets: new Array(HISTOGRAM_BUCKETS.length).fill(0),
      };
      histograms.set(canonical, histogram);
    }
    histogram.count += 1;
    histogram.sum += value;
    for (let index = 0; index < HISTOGRAM_BUCKETS.length; index += 1) {
      if (value <= HISTOGRAM_BUCKETS[index]) histogram.buckets[index] += 1;
    }
  }

  // Records one upstream attempt outcome.
  function recordAttempt({ model, provider, outcome }) {
    increment('smolrouter_requests_total', { model, provider, outcome });
  }

  // Records observed token usage, cached tokens, and estimated cost/savings.
  function recordUsage({ model, inputTokens = 0, outputTokens = 0, cachedTokens = 0, cost = 0, savedCost = 0 }) {
    increment('smolrouter_tokens_total', { model, direction: 'input' }, inputTokens);
    increment('smolrouter_tokens_total', { model, direction: 'output' }, outputTokens);
    increment('smolrouter_cached_tokens_total', { model }, cachedTokens);
    increment('smolrouter_estimated_cost_usd_total', { model }, cost);
    increment('smolrouter_provider_cache_saved_usd_total', { model }, savedCost);
  }

  // Records a response-cache decision and its estimated savings.
  function recordCache({ model, outcome, savedCost = 0 }) {
    if (outcome === 'hit') increment('smolrouter_cache_hits_total', { model });
    else if (outcome === 'coalesced') increment('smolrouter_cache_coalesced_total', { model });
    else increment('smolrouter_cache_misses_total', { model });
    increment('smolrouter_cache_saved_usd_total', { model }, savedCost);
  }

  // Records a probe result.
  function recordProbe({ model, provider, ok }) {
    increment('smolrouter_probes_total', { model, provider, outcome: ok ? 'success' : 'failure' });
  }

  // Records a data-cloak decision, categories, scan bytes, and detection duration.
  function recordDataCloak({ outcome, categories = {}, durationMs, scanBytes }) {
    increment('smolrouter_data_cloak_requests_total', { outcome });
    for (const [category, count] of Object.entries(categories)) {
      if (Number(count) > 0) increment('smolrouter_data_cloak_entities_total', { category }, count);
    }
    if (Number(scanBytes) > 0) {
      increment('smolrouter_data_cloak_scan_bytes_total', {}, Number(scanBytes));
    }
    if (Number.isFinite(durationMs)) {
      observe('smolrouter_data_cloak_detection_seconds', { outcome }, durationMs / 1000);
    }
  }

  // Records a response restoration that failed closed.
  function recordDataCloakRestoreFailure() {
    increment('smolrouter_data_cloak_restore_failures_total', {});
  }

  // Records a request rejected because a token budget was exhausted.
  function recordBudgetRejection() {
    increment('smolrouter_budget_rejections_total', {});
  }

  // Renders the current snapshot in Prometheus text exposition format.
  function render(registry) {
    const lines = [
      '# HELP smolrouter_up Whether the gateway process is running.',
      '# TYPE smolrouter_up gauge',
      'smolrouter_up 1',
      '# HELP smolrouter_uptime_seconds Process uptime in seconds.',
      '# TYPE smolrouter_uptime_seconds gauge',
      `smolrouter_uptime_seconds ${Math.floor((Date.now() - startedAt) / 1000)}`,
      '# HELP smolrouter_requests_total Upstream attempts by model, provider, and outcome.',
      '# TYPE smolrouter_requests_total counter',
    ];
    const counterLines = [];
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_requests_total')) counterLines.push(`${series} ${value}`);
    }
    lines.push(...counterLines);
    lines.push(
      '# HELP smolrouter_tokens_total Observed tokens by model and direction.',
      '# TYPE smolrouter_tokens_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_tokens_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_estimated_cost_usd_total Estimated upstream cost in USD.',
      '# TYPE smolrouter_estimated_cost_usd_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_estimated_cost_usd_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_probes_total Probe results by model, provider, and outcome.',
      '# TYPE smolrouter_probes_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_probes_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_budget_rejections_total Requests rejected by token budgets.',
      '# TYPE smolrouter_budget_rejections_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_budget_rejections_total')) lines.push(`${series} ${value}`);
    }
    for (const family of [
      ['smolrouter_cached_tokens_total', 'Provider-cached input tokens observed.'],
      ['smolrouter_cache_hits_total', 'Exact response-cache hits.'],
      ['smolrouter_cache_misses_total', 'Exact response-cache misses.'],
      ['smolrouter_cache_coalesced_total', 'Requests coalesced by singleflight.'],
      ['smolrouter_cache_saved_usd_total', 'Estimated savings from the response cache.'],
      ['smolrouter_provider_cache_saved_usd_total', 'Estimated savings from provider prompt caching.'],
    ]) {
      lines.push(`# HELP ${family[0]} ${family[1]}`, `# TYPE ${family[0]} counter`);
      for (const [series, value] of counters) {
        if (series.startsWith(family[0])) lines.push(`${series} ${value}`);
      }
    }
    lines.push(
      '# HELP smolrouter_data_cloak_requests_total Data-cloak request outcomes.',
      '# TYPE smolrouter_data_cloak_requests_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_data_cloak_requests_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_data_cloak_entities_total Sensitive entities detected by category.',
      '# TYPE smolrouter_data_cloak_entities_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_data_cloak_entities_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_data_cloak_scan_bytes_total Prompt bytes inspected by data cloak.',
      '# TYPE smolrouter_data_cloak_scan_bytes_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_data_cloak_scan_bytes_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_data_cloak_restore_failures_total Response restorations that failed closed.',
      '# TYPE smolrouter_data_cloak_restore_failures_total counter',
    );
    for (const [series, value] of counters) {
      if (series.startsWith('smolrouter_data_cloak_restore_failures_total')) lines.push(`${series} ${value}`);
    }
    lines.push(
      '# HELP smolrouter_data_cloak_detection_seconds Data-cloak detection duration in seconds.',
      '# TYPE smolrouter_data_cloak_detection_seconds histogram',
    );
    for (const histogram of histograms.values()) {
      if (histogram.name !== 'smolrouter_data_cloak_detection_seconds') continue;
      for (let index = 0; index < HISTOGRAM_BUCKETS.length; index += 1) {
        lines.push(`${histogram.name}_bucket${labelText({ ...histogram.labels, le: HISTOGRAM_BUCKETS[index] })} ${histogram.buckets[index]}`);
      }
      lines.push(`${histogram.name}_bucket${labelText({ ...histogram.labels, le: '+Inf' })} ${histogram.count}`);
      lines.push(`${histogram.name}_sum${labelText(histogram.labels)} ${histogram.sum}`);
      lines.push(`${histogram.name}_count${labelText(histogram.labels)} ${histogram.count}`);
    }
    lines.push(
      '# HELP smolrouter_route_healthy Whether a route is currently routable (0/1).',
      '# TYPE smolrouter_route_healthy gauge',
    );
    const now = Date.now();
    for (const model of registry.modelsById.values()) {
      for (const route of registry.routesForModel(model.id)) {
        const provider = registry.providerById(route.providerId);
        const healthy = isRouteAvailable(registry, route, now) ? 1 : 0;
        lines.push(`smolrouter_route_healthy${labelText({ model: model.name, provider: provider?.name ?? `#${route.providerId}` })} ${healthy}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }

  return {
    recordAttempt, recordUsage, recordProbe, recordBudgetRejection, recordCache,
    recordDataCloak, recordDataCloakRestoreFailure, render,
  };
}
