import { isAccessError, isResourceLimitError, publicCall, QueryError } from '../core/query-error.js';
import { fullHistoryRequested, referenceTime, resolveHistory, validateHistoryPolicy } from '../core/history.js';
import { validateAuthorizedPlan, validatePlanAgainstSchema } from '../core/plan.js';
import { nonExecutableOutcome } from '../core/planner-outcome.js';
import { queryRequirements, recognizeIntent, validateIntent } from '../core/query-intent.js';
import { authorizeSchema, normalizeSchema, visibleDescriptions } from '../core/static-schema.js';
import { publicPlan } from '../core/public-plan.js';
import { byteLength } from '../platform/web.js';

async function readBody(request, maximum) {
  if (!request.body) throw Error('Missing request body');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw Error('Request body limit exceeded');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function createPlannerHandlerInternal({
  authenticate, authorize, plan, authorizePublicPlan, rateLimit, requireHttps = true, maxRequestBytes = 16384,
  maxPipelineStages = 10, historicalPolicy, referenceClock
}) {
  if ([authenticate, authorize, plan].some(hook => typeof hook !== 'function')) {
    throw new QueryError('INVALID_OPTION', 'Planner authentication, authorization and planning hooks are required');
  }
  if (authorizePublicPlan !== undefined && typeof authorizePublicPlan !== 'function') throw new QueryError('INVALID_OPTION');
  const response = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  const denied = () => response(403, { code: 'ACCESS_DENIED' });
  return async request => {
    if (request.method !== 'POST') return response(405, { code: 'METHOD_NOT_ALLOWED' });
    if (requireHttps && new URL(request.url).protocol !== 'https:') {
      return denied();
    }
    let validatingOutput = false;
    try {
      const identity = await authenticate(request);
      if (!identity) return response(401, { code: 'ACCESS_DENIED' });
      if (rateLimit && await rateLimit(identity, request) !== true) return response(429, { code: 'RATE_LIMITED' });
      let input;
      try { input = await readBody(request, maxRequestBytes); }
      catch { return response(400, { code: 'INVALID_REQUEST' }); }
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(key => !['datasetId', 'question', 'requirements'].includes(key)) ||
          typeof input.datasetId !== 'string' || !input.datasetId || input.datasetId.length > 128 ||
          typeof input.question !== 'string' || !input.question.trim() || input.question.length > 8000) {
        return response(400, { code: 'INVALID_REQUEST' });
      }
      try { if (input.requirements !== undefined) input.requirements = queryRequirements(input.requirements); }
      catch { return response(400, { code: 'INVALID_REQUEST' }); }
      let context;
      try { context = await authorize(identity, input.datasetId, request); }
      catch { return denied(); }
      if (!context) return denied();
      let historicalScope;
      try {
        const policy = await historicalPolicy?.(context, input.datasetId);
        if (policy) {
          validateHistoryPolicy(policy);
          historicalScope = resolveHistory(policy, { question: input.question }, referenceTime(referenceClock)).scope;
        } else if (fullHistoryRequested(input.question)) {
          return denied();
        }
      } catch (error) {
        if (isAccessError(error)) return denied();
        if (error?.code === 'DATE_RANGE_EXCEEDED') return response(400, { code: 'DATE_RANGE_EXCEEDED' });
        throw error;
      }
      const schema = context.schema && authorizeSchema(normalizeSchema(context.schema), context);
      const bindingNames = Object.fromEntries((input.requirements?.bindings ?? []).map(binding => [binding.parameter, true]));
      const intent = recognizeIntent(input.question, schema, schema && visibleDescriptions(schema, context.fieldDescriptions),
        input.requirements, bindingNames);
      if (input.requirements && intent.unavailable) return response(422, { code: 'QUERY_INTENT_MISMATCH' });
      let output;
      try {
        output = await plan({ ...structuredClone(input), context, historicalScope, signal: request.signal });
      } catch (error) {
        if (isResourceLimitError(error)) return response(422, { code: error.code });
        return isAccessError(error) ? denied() : response(502, { code: 'PROVIDER_UNAVAILABLE' });
      }
      validatingOutput = true;
      if (typeof output === 'string' && byteLength(output) > 65536) throw new QueryError('PROVIDER_RESPONSE_LIMIT_EXCEEDED');
      const validation = { maxPipelineStages, timeZone: historicalScope?.timeZone };
      const candidate = typeof output === 'string' ? JSON.parse(output) : output;
      const outcome = nonExecutableOutcome(candidate);
      if (outcome) return response(200, { outcome });
      const validated = validateAuthorizedPlan(candidate, {
        ...validation, allowedPaths: context.allowedPaths, deniedPaths: context.deniedPaths,
        parameters: input.requirements?.bindings.length || intent?.firstElement?.binding ? undefined : {}
      }, 'ACCESS_DENIED');
      if (validated.version === 2 && validated.dataset !== undefined && validated.dataset !== input.datasetId) {
        return denied();
      }
      if (context.schema !== undefined) validatePlanAgainstSchema(validated, context.schema, validation);
      validateIntent(validated, intent);
      const visible = publicPlan(validated, context.schema, validation);
      if (!visible.redacted) return response(200, visible);
      // The browser needs an executable plan. Only a trusted host can approve
      // transport of values or metadata for which the handler lacks provenance.
      const executable = structuredClone(validated);
      validatingOutput = false;
      if (await authorizePublicPlan?.(structuredClone(executable), context) === true) return response(200, executable);
      return denied();
    } catch (error) {
      if (isAccessError(error)) return denied();
      if (isResourceLimitError(error)) return response(422, { code: error.code });
      if (validatingOutput && error?.code === 'QUERY_INTENT_MISMATCH') return response(422, { code: 'QUERY_INTENT_MISMATCH' });
      if (validatingOutput) return response(502, { code: 'INVALID_QUERY_PLAN' });
      return response(502, { code: 'PROVIDER_UNAVAILABLE' });
    }
  };
}
export const createPlannerHandler = publicCall(createPlannerHandlerInternal, 'INVALID_OPTION');
