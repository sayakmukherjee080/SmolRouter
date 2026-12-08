// Token budget reservation and settlement helper shared by cache hits and upstream attempts.
import { openAiError } from '../util/body.js';
import { applyBudgetHeaders } from './billing_headers.js';
import { maxDownstreamEstimate } from './pricing.js';

// Creates a reservation helper bound to one gateway request.
export function createUsageReserver({
  registry, token, model, fxRate, currency, metrics, logger, onReserved, budgetRatio,
}) {
  return ({ inputTokens, outputTokens }) => {
    const hasAmountRules = registry.budgetRulesForToken(token.id).some((rule) => rule.metric === 'amount');
    const estimatedAmount = maxDownstreamEstimate(model, registry.routesForModel(model.id), fxRate,
      { inputTokens, outputTokens }, currency);
    if (hasAmountRules && estimatedAmount === null) {
      return { error: openAiError('Currency conversion unavailable for amount budgets', 'fx_unavailable', 503, 'api_error') };
    }
    const reservation = registry.reserveTokenRules(token, {
      tokensIn: inputTokens, tokensOut: outputTokens, amount: estimatedAmount ?? 0,
    });
    if (!reservation.ok) {
      metrics?.recordBudgetRejection();
      const response = openAiError(`Token budget exceeded (${reservation.reason})`, 'budget_exceeded', 429, 'insufficient_quota');
      applyBudgetHeaders(response.headers, registry.tokenBudgetReport(token, budgetRatio()));
      return { error: response };
    }
    const handles = reservation.handles;
    onReserved();
    const settlement = { settled: false };
    // Reconciles reserved rule counters with actual usage exactly once.
    const settle = (actual, when = Date.now()) => {
      if (settlement.settled) return;
      try {
        registry.reconcileTokenRules(handles, actual, when);
      } catch (error) {
        logger.error('token rule reconcile failed', { tokenId: token.id, error: error.message });
        registry.releaseTokenRules(handles);
      } finally {
        settlement.settled = true;
        registry.endRequest();
      }
    };
    // Releases unused reservations exactly once.
    const abandon = () => {
      if (settlement.settled) return;
      settlement.settled = true;
      try {
        registry.releaseTokenRules(handles);
      } finally {
        registry.endRequest();
      }
    };
    return { settle, abandon };
  };
}
