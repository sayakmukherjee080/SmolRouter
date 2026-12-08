// Runs one custom data-cloak rule in an isolated process for red-team timeout checks.
import { createDataCloak } from '../src/gateway/data_cloak.js';

const [pattern, text] = process.argv.slice(2);
const cloak = createDataCloak({
  mode: 'cloak',
  categories: ['secrets', 'credentials', 'pii'],
  customRules: [{ name: 'probe', pattern, group: 'pii' }],
});
const result = cloak.cloakPayload({ messages: [{ role: 'user', content: text }] });
console.log(result.stats.count);
