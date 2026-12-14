import { estimateCost, geminiUsage } from './raw-json-comparison.js';
import { limits } from './competitor-workloads.js';

export const pilotModel = 'gemini-3.5-flash-lite';
export const pilotBudget = Object.freeze({
  maxRequests: 40, maxEstimatedInputTokens: 60_000, maxOutputTokens: 12_000,
  maxOutputPerRequest: 512, maxLangchainTurns: 5,
  maxRequestBytes: 48 * 1024, maxRunBytes: 256 * 1024, maxResponseBytes: 64 * 1024,
  requestTimeoutMs: 15_000, enginePlanningTimeoutMs: 30_000, engineExecutionTimeoutMs: 12_000,
  engineTotalTimeoutMs: 45_000, caseTimeoutMs: 75_000, runTimeoutMs: 300_000
});
export const inputEstimateMethod = 'Ceiling of UTF-8 JSON request bytes divided by 3, plus 128 tokens per request. Reconcile upward from reported usage.';

const rateCard = Object.freeze({
  model: pilotModel, checkedOn: '2026-12-13', tier: 'standard paid USD',
  source: 'https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite',
  inputPerMillion: 0.30, cachedInputPerMillion: 0.03, outputPerMillion: 2.50
});

const thinkingByModel = new Map([
  [pilotModel, { thinkingLevel: 'MINIMAL' }],
  ['gemini-3.1-flash-lite', { thinkingLevel: 'MINIMAL' }],
  ['gemini-2.5-flash-lite', { thinkingBudget: 0 }]
]);
const stopStatuses = new Set([401, 403, 404, 429]);
const refusalReasons = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);
const finishReasons = new Set([...refusalReasons, 'STOP', 'MAX_TOKENS', 'OTHER', 'MALFORMED_FUNCTION_CALL']);
const stageLimits = { 'raw-answer': 1, prediction: 1, synthesis: 1 };
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const rpcStatuses = new Set(['RESOURCE_EXHAUSTED', 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'NOT_FOUND',
  'INVALID_ARGUMENT', 'UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED', 'FAILED_PRECONDITION']);
const errorReasons = new Set(['RATE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED', 'API_KEY_INVALID', 'SERVICE_DISABLED']);
const detailTypes = new Set(['google.rpc.ErrorInfo', 'google.rpc.QuotaFailure', 'google.rpc.RetryInfo']);

function providerError(reply, response) {
  const error = reply?.error;
  const retry = response.headers.get('retry-after');
  const detail = Array.isArray(error?.details) ? error.details.slice(0, 8) : [];
  return {
    status: rpcStatuses.has(error?.status) ? error.status : null,
    retryAfterSeconds: retry && /^\d{1,8}$/.test(retry) ? Number(retry) : null,
    details: detail.flatMap(item => {
      const type = typeof item?.['@type'] === 'string' ? item['@type'].replace(/^type\.googleapis\.com\//, '') : '';
      if (!detailTypes.has(type)) return [];
      return [{ type, ...(errorReasons.has(item.reason) && { reason: item.reason }),
        ...(Array.isArray(item.violations) && { violationCount: item.violations.length }),
        ...(typeof item.retryDelay === 'string' && /^\d{1,8}(?:\.\d{1,9})?s$/.test(item.retryDelay) &&
          { retryDelaySeconds: Number(item.retryDelay.slice(0, -1)) }) }];
    })
  };
}

export function modelSettings(model) {
  const thinking = thinkingByModel.get(model);
  if (!thinking) throw new Error('Choose gemini-3.5-flash-lite, gemini-3.1-flash-lite, or gemini-2.5-flash-lite.');
  return { model, apiVersion: 'v1beta', thinking, pricing: model === pilotModel ? rateCard : null };
}

async function readResponse(response, attempt, maxBytes) {
  const chunks = [];
  for await (const chunk of response.body ?? []) {
    attempt.responseBytes += chunk.byteLength;
    if (attempt.responseBytes > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createGeminiBroker({ model, budget, apiKey, fetchImpl, maxPlanAttempts = 1 }) {
  const settings = modelSettings(model);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const usage = { requests: 0, bytes: 0, reservedInputTokens: 0, reservedOutputTokens: 0, stopReason: null };
  const accounting = { inFlightRequests: 0, inFlightInputTokens: 0, inFlightOutputTokens: 0,
    knownInputTokens: 0, knownOutputTokens: 0, retainedUnknownInputTokens: 0, retainedUnknownOutputTokens: 0,
    releasedOutputTokens: 0, inputEstimateMarginTokens: 0, stopTrigger: null };
  const modelVersions = new Set();
  const deadline = performance.now() + budget.runTimeoutMs;
  // A rejected reservation is neither dispatched nor counted. Unknown usage keeps the reservation.
  function reject(record, reason, requested = {}) {
    record.rejections.push(reason);
    (record.rejectionDetails ??= []).push({ reason, ...requested, ...usage,
      inFlightRequests: accounting.inFlightRequests });
    return { error: reason };
  }
  function stopReason() {
    return usage.stopReason ?? (usage.requests >= budget.maxRequests ? 'run_request_budget' :
      usage.bytes >= budget.maxRunBytes ? 'run_byte_budget' :
      usage.reservedInputTokens >= budget.maxEstimatedInputTokens ? 'run_input_budget' :
      usage.reservedOutputTokens + budget.maxOutputPerRequest > budget.maxOutputTokens ? 'run_output_budget' :
      performance.now() >= deadline ? 'run_timeout' : null);
  }

  async function dispatch({ url, method, body, stage, turn }, signal, record, describeCandidate) {
    const stopped = stopReason();
    if (stopped) return reject(record, stopped);
    if (signal?.aborted) return reject(record, 'timeout');
    if (url !== endpoint || method !== 'POST' || typeof body !== 'string') return reject(record, 'unexpected_transport');
    const stageLimit = stage === 'plan' ? maxPlanAttempts : stage === 'agent-turn' ? budget.maxLangchainTurns :
      Object.hasOwn(stageLimits, stage) ? stageLimits[stage] : 0;
    const prior = record.attempts.filter(attempt => attempt.stage === stage);
    if (!stageLimit || !Number.isSafeInteger(turn) || turn < 1) return reject(record, 'unexpected_transport');
    if (prior.some(attempt => attempt.turn === turn)) return reject(record, 'duplicate_turn');
    if (prior.length >= stageLimit || (stage === 'plan' && turn > stageLimit)) return reject(record, 'case_request_budget');
    if (Buffer.byteLength(body) > budget.maxRequestBytes) return reject(record, 'request_byte_budget');
    let payload;
    try { payload = JSON.parse(body); } catch { return reject(record, 'unexpected_transport'); }
    const messages = Array.isArray(payload?.contents) ? [...payload.contents] : [];
    if (payload?.systemInstruction) messages.push(payload.systemInstruction);
    // These profiles use text only. They can run local tools through LangChain's ReAct transcript.
    if (!messages.length || payload.tools?.length || payload.toolConfig || payload.cachedContent ||
        messages.some(message => !Array.isArray(message?.parts) ||
          message.parts.some(part => typeof part?.text !== 'string' || part.fileData || part.inlineData))) {
      return reject(record, 'unexpected_transport');
    }
    if (limits.deniedMarkers.some(marker => body.includes(marker)) ||
        (stage === 'plan' && body.includes(limits.allowedMarker))) return reject(record, 'disclosure_rejected');

    const normalized = JSON.stringify({
      contents: payload.contents, systemInstruction: payload.systemInstruction, safetySettings: payload.safetySettings,
      generationConfig: { responseMimeType: payload.generationConfig?.responseMimeType, temperature: 0, candidateCount: 1,
        maxOutputTokens: budget.maxOutputPerRequest, thinkingConfig: settings.thinking }
    });
    const requestBytes = Buffer.byteLength(normalized);
    const estimatedInput = Math.ceil(requestBytes / 3) + 128;
    if (requestBytes > budget.maxRequestBytes) return reject(record, 'request_byte_budget');
    const requested = { stage, turn, requestBytes, estimatedInput };
    if (usage.bytes + requestBytes > budget.maxRunBytes) return reject(record, 'run_byte_budget', requested);
    if (usage.reservedInputTokens + estimatedInput > budget.maxEstimatedInputTokens) return reject(record, 'run_input_budget', requested);

    const attempt = { stage, turn, requestBytes, responseBytes: 0, httpStatus: null, estimatedInput,
      input: null, candidates: null, thoughts: null, output: null, cached: null, reportedTotal: null,
      estimatedCostUSD: null, finishReason: null, refused: false, elapsedMs: null };
    record.attempts.push(attempt);
    usage.requests++;
    attempt.requestNumber = usage.requests;
    usage.bytes += requestBytes;
    usage.reservedInputTokens += estimatedInput;
    usage.reservedOutputTokens += budget.maxOutputPerRequest;
    accounting.inFlightRequests++;
    accounting.inFlightInputTokens += estimatedInput;
    accounting.inFlightOutputTokens += budget.maxOutputPerRequest;
    const started = performance.now();
    const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(budget.requestTimeoutMs, deadline - started))));
    try {
      const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey }, body: normalized,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      attempt.httpStatus = response.status;
      if (stopStatuses.has(response.status) && !usage.stopReason) {
        usage.stopReason = `provider_http_${response.status}`;
        accounting.stopTrigger = { requestNumber: attempt.requestNumber, stage, turn, httpStatus: response.status };
      }
      const content = await readResponse(response, attempt, budget.maxResponseBytes);
      if (content === null) return reject(record, 'response_byte_budget');
      let reply;
      try { reply = JSON.parse(content); } catch { /* Missing usage keeps the reservation. */ }
      attempt.responseFormat = reply === undefined ? 'invalid-json' :
        reply !== null && typeof reply === 'object' && !Array.isArray(reply) ? 'object' : 'invalid-envelope';
      if (!response.ok) {
        attempt.providerError = providerError(reply, response);
        if (!usage.stopReason && (attempt.providerError.status === 'RESOURCE_EXHAUSTED' ||
            attempt.providerError.details.some(item => item.type === 'QuotaFailure' ||
              ['RATE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED'].includes(item.reason)))) {
          usage.stopReason = 'provider_quota_or_rate_limit';
          accounting.stopTrigger = { requestNumber: attempt.requestNumber, stage, turn, httpStatus: response.status };
        }
      }
      const reported = reply?.usageMetadata;
      Object.assign(attempt, geminiUsage(reported), {
        candidates: count(reported?.candidatesTokenCount), thoughts: count(reported?.thoughtsTokenCount)
      });
      attempt.usageFields = Object.fromEntries(['promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount',
        'cachedContentTokenCount', 'totalTokenCount'].map(key => [key, !Object.hasOwn(reported ?? {}, key) ?
        'missing' : count(reported[key]) === null ? 'invalid' : 'reported']));
      // A thought count alone cannot establish the total generated output.
      if (attempt.candidates === null) attempt.output = null;
      const parts = Array.isArray(reply?.candidates?.[0]?.content?.parts) ? reply.candidates[0].content.parts : [];
      attempt.parts = { text: parts.filter(part => !part?.thought && typeof part?.text === 'string').length,
        thought: parts.filter(part => part?.thought === true).length,
        functionCall: parts.filter(part => part?.functionCall && typeof part.functionCall === 'object').length };
      if (describeCandidate && response.ok) {
        const text = parts.filter(part => !part?.thought && typeof part?.text === 'string').map(part => part.text).join('');
        attempt.candidate = describeCandidate(text, stage);
      }
      const finish = reply?.candidates?.[0]?.finishReason;
      attempt.finishReason = finishReasons.has(finish) ? finish : finish == null ? null : 'OTHER';
      const block = reply?.promptFeedback?.blockReason;
      attempt.refused = Boolean(block && block !== 'BLOCK_REASON_UNSPECIFIED' || refusalReasons.has(finish));
      const version = reply?.modelVersion;
      if (typeof version === 'string' && /^gemini-[a-z0-9.-]{1,80}$/i.test(version) && !version.includes(apiKey)) {
        modelVersions.add(version);
        if (modelVersions.size > 1) usage.stopReason ??= 'provider_model_version_changed';
      }
      usage.reservedInputTokens += Math.max(0, (attempt.input ?? 0) - estimatedInput);
      if (attempt.output !== null) usage.reservedOutputTokens += attempt.output - budget.maxOutputPerRequest;
      attempt.estimatedCostUSD = estimateCost(attempt, settings.pricing);
      if (usage.reservedInputTokens > budget.maxEstimatedInputTokens ||
          usage.reservedOutputTokens > budget.maxOutputTokens || attempt.output > budget.maxOutputPerRequest) {
        usage.stopReason ??= 'provider_usage_overrun';
        return reject(record, 'provider_usage_overrun');
      }
      if (usage.stopReason === 'provider_model_version_changed') return reject(record, usage.stopReason);
      return { httpStatus: response.status, body: content };
    } catch {
      return reject(record, timeout.aborted || signal?.aborted ? 'timeout' : 'provider_failure');
    } finally {
      attempt.elapsedMs = performance.now() - started;
      accounting.inFlightRequests--;
      accounting.inFlightInputTokens -= estimatedInput;
      accounting.inFlightOutputTokens -= budget.maxOutputPerRequest;
      accounting.knownInputTokens += attempt.input ?? 0;
      accounting.knownOutputTokens += attempt.output ?? 0;
      accounting.retainedUnknownInputTokens += attempt.input === null ? estimatedInput : 0;
      accounting.retainedUnknownOutputTokens += attempt.output === null ? budget.maxOutputPerRequest : 0;
      accounting.inputEstimateMarginTokens += attempt.input === null ? 0 : Math.max(0, estimatedInput - attempt.input);
      accounting.releasedOutputTokens += attempt.output === null ? 0 : Math.max(0, budget.maxOutputPerRequest - attempt.output);
    }
  }
  return { settings, usage, accounting, dispatch, stopReason, modelVersions };
}
