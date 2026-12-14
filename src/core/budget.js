import { now, byteLength } from '../platform/web.js';
import { QueryError } from './query-error.js';

export const aiLimits = {
  maxAICalls: 2, maxPlanningTimeMs: 3000, maxInputBytes: 16000,
  maxInputTokensPerCall: 4000, maxOutputTokensPerCall: 1000,
  maxTotalInputTokens: 8000, maxTotalOutputTokens: 2000, maxCostUSD: undefined
};

export const isTokenCount = value => Number.isSafeInteger(value) && value >= 0;

export class ResourceBudget {
  constructor({
    maxAICalls = aiLimits.maxAICalls, maxPlanningTimeMs = aiLimits.maxPlanningTimeMs, maxInputBytes = aiLimits.maxInputBytes,
    maxInputTokensPerCall = aiLimits.maxInputTokensPerCall, maxOutputTokensPerCall = aiLimits.maxOutputTokensPerCall,
    maxTotalInputTokens = aiLimits.maxTotalInputTokens, maxTotalOutputTokens = aiLimits.maxTotalOutputTokens, countTokens = byteLength, maxCostUSD
  } = {}) {
    for (const value of [maxAICalls, maxPlanningTimeMs, maxInputBytes, maxInputTokensPerCall,
      maxOutputTokensPerCall, maxTotalInputTokens, maxTotalOutputTokens]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new QueryError('INVALID_BUDGET');
    }
    if (maxPlanningTimeMs > 2147483647) throw new QueryError('INVALID_BUDGET');
    if (maxCostUSD !== undefined && (!Number.isFinite(maxCostUSD) || maxCostUSD < 0)) {
      throw new QueryError('INVALID_BUDGET');
    }
    this.maxCostUSD = maxCostUSD;
    this.reservedCost = 0;
    this.maxAICalls = maxAICalls;
    this.maxInputBytes = maxInputBytes;
    this.maxInputTokensPerCall = maxInputTokensPerCall;
    this.maxOutputTokensPerCall = maxOutputTokensPerCall;
    this.maxTotalInputTokens = maxTotalInputTokens;
    this.maxTotalOutputTokens = maxTotalOutputTokens;
    this.countTokens = countTokens;
    this.deadline = now() + maxPlanningTimeMs;
    this.calls = 0;
    this.input = 0;
    this.output = 0;
  }

  fork() {
    return Object.assign(Object.create(ResourceBudget.prototype), this);
  }

  remaining() {
    const milliseconds = Math.floor(this.deadline - now());
    if (milliseconds < 1) throw new QueryError('PLANNING_TIMEOUT');
    return milliseconds;
  }

  reserve(prompt, pricing, outputLimit = this.maxOutputTokensPerCall) {
    if (!isTokenCount(outputLimit) || outputLimit < 1 || outputLimit > this.maxOutputTokensPerCall) throw new QueryError('INVALID_BUDGET');
    const milliseconds = this.remaining();
    if (byteLength(prompt) > this.maxInputBytes) throw new QueryError('PROMPT_BYTE_BUDGET_EXCEEDED');
    if (this.calls >= this.maxAICalls) throw new QueryError('AI_CALL_BUDGET_EXCEEDED');
    const tokens = this.countTokens(prompt);
    if (!Number.isSafeInteger(tokens) || tokens < 0 || tokens > this.maxInputTokensPerCall ||
        tokens + this.input > this.maxTotalInputTokens ||
        outputLimit > this.maxTotalOutputTokens - this.output) {
      throw new QueryError('TOKEN_BUDGET_EXCEEDED');
    }
    if (this.maxCostUSD !== undefined) {
      if (![pricing?.inputPerMillion, pricing?.outputPerMillion].every(value =>
        Number.isFinite(value) && value >= 0)) throw new QueryError('COST_BUDGET_EXCEEDED');
      const estimate = (tokens * pricing.inputPerMillion +
        outputLimit * pricing.outputPerMillion) / 1e6;
      if (estimate + this.reservedCost > this.maxCostUSD) throw new QueryError('COST_BUDGET_EXCEEDED');
      this.reservedCost += estimate;
    }
    this.calls++;
    this.input += tokens;
    this.output += outputLimit;
    return milliseconds;
  }

  recordInput(reported, prior, pricing) {
    if (!isTokenCount(reported)) return;
    const additional = Math.max(0, prior + reported - this.input);
    this.input += additional;
    if (reported > this.maxInputTokensPerCall || this.input > this.maxTotalInputTokens) {
      throw new QueryError('TOKEN_BUDGET_EXCEEDED');
    }
    if (additional && this.maxCostUSD !== undefined) {
      this.reservedCost += additional * pricing.inputPerMillion / 1e6;
      if (this.reservedCost > this.maxCostUSD) throw new QueryError('COST_BUDGET_EXCEEDED');
    }
  }

  recordOutput(reported, reserved) {
    if (!isTokenCount(reported)) return;
    const prior = this.output - reserved;
    this.output = prior + reported;
    if (reported > reserved || reported > this.maxTotalOutputTokens - prior) {
      throw new QueryError('TOKEN_BUDGET_EXCEEDED');
    }
  }
}
