import { normalizeSchema, authorizeSchema, conformToSchema, validatePlanSchema, visibleDescriptions } from './static-schema.js';
import { executableCandidate } from './planner-outcome.js';
import { queryRequirements, recognizeIntent, validateIntent } from './query-intent.js';
import { authorizedSnapshot, schemaIdentity } from './client.js';
import { queryDeadline, inheritedDeadline } from './deadline.js';
import { createTelemetry, observePlanningWork } from './telemetry.js';
import { fullHistoryRequested, validateHistoryPolicy, resolveHistory, referenceTime } from './history.js';
import { admitDataset, defaultDatasetRows, policy as fieldPolicy, project, read, tokens } from './path.js';
import { byteLength } from '../platform/web.js';
import { run, validateAuthorizedPlan } from './plan.js';
import { publicPlan, publicValue } from './public-plan.js';
import { inspectProjectedSchema } from './schema.js';
import { QueryError, isAccessError, isResourceLimitError, publicMethods } from './query-error.js';

const scopes = ['currentPage', 'loadedData', 'filteredData', 'dateRange', 'entireTable', 'fullHistory'];

function reject(code) {
  throw new QueryError(code);
}

function planningMetadata(dataset, context) {
  if (!dataset.protectedMetadata) return undefined;
  try {
    const grant = dataset.metadataPolicy?.(context);
    if (grant === undefined) return {};
    if (!grant || ![Object.prototype, null].includes(Object.getPrototypeOf(grant))) reject('ACCESS_DENIED');
    const { allowedPaths, fieldDescriptions } = grant;
    const metadata = {};
    if (allowedPaths !== undefined) {
      if (!Array.isArray(allowedPaths)) reject('ACCESS_DENIED');
      metadata.allowedPaths = [...new Set(allowedPaths)].sort();
      fieldPolicy(metadata);
    }
    if (fieldDescriptions !== undefined) {
      if (!fieldDescriptions || ![Object.prototype, null].includes(Object.getPrototypeOf(fieldDescriptions))) {
        reject('ACCESS_DENIED');
      }
      metadata.fieldDescriptions = Object.fromEntries(Object.keys(fieldDescriptions).sort().map(key => {
        const value = read(fieldDescriptions, [key]);
        if (typeof value !== 'string') reject('ACCESS_DENIED');
        return [key, value];
      }));
    }
    return metadata;
  } catch {
    reject('ACCESS_DENIED');
  }
}

function declaredForPlanning(dataset, metadata) {
  if (!metadata || !dataset.visibleSchema) return dataset.visibleSchema;
  return metadata.allowedPaths && authorizeSchema(dataset.visibleSchema, metadata);
}

function authorizeDatabase(dataset, request) {
  try {
    const result = dataset.adapter.authorize(request);
    if (result === false) reject('ACCESS_DENIED');
    return result;
  } catch (error) {
    reject(error?.code === 'DATE_RANGE_EXCEEDED' ? 'DATE_RANGE_EXCEEDED' : 'ACCESS_DENIED');
  }
}

function readAuthorizationState(dataset, context) {
  if (!dataset.authorizationState) return undefined;
  try {
    const { revision, signal } = dataset.authorizationState(context);
    if (!(typeof revision === 'string' && revision.length > 0 && revision.length <= 256 ||
        Number.isSafeInteger(revision)) || signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) {
      reject('ACCESS_DENIED');
    }
    return { revision, signal };
  } catch {
    reject('ACCESS_DENIED');
  }
}

// Dataset configuration is supplied by the host. Request context must come from authentication.
export function attachDatasets(client, options = {}) {
  options = { ...options, allowedPaths: options.allowedPaths?.slice(), deniedPaths: options.deniedPaths?.slice() };
  const datasets = new Map();
  const active = new Map();
  let retainedBytes = 0;
  let revision = 0;
  if (options.maxRegistryBytes !== undefined && (!Number.isSafeInteger(options.maxRegistryBytes) || options.maxRegistryBytes < 1)) reject('INVALID_OPTION');
  const telemetry = createTelemetry(options.telemetry === true);
  async function observe(work) {
    const start = performance.now();
    let executed;
    try {
      const value = await work(result => { executed = result; });
      telemetry.record(start, value);
      return value;
    } catch (error) { telemetry.record(start, executed, error); throw error; }
  }
  function storeDataset(input, update = false) {
    const { id, data, policy = {}, scope = 'loadedData', version = '1', complete = false,
      source = 'json', tenantId, authorize, authorizationState, rowFilter, metadataPolicy, adapter,
      currentPage, filteredData, pagination, schema } = input;
    if (typeof id !== 'string' || !id || id.length > 128) reject('INVALID_DATASET_ID');
    if (!scopes.includes(scope)) reject('UNSUPPORTED_SCOPE');
    if ([metadataPolicy, authorizationState].some(hook => hook !== undefined && typeof hook !== 'function')) reject('INVALID_DATASET');
    if (policy.dateField) {
      tokens(policy.dateField);
      validateHistoryPolicy(policy);
    }
    if (!datasets.has(id) && datasets.size >= (options.maxDatasets ?? 10)) reject('DATASET_LIMIT_EXCEEDED');
    if (source === 'postgresql' || adapter !== undefined) {
      if (typeof adapter?.execute !== 'function' || typeof adapter.authorize !== 'function') reject('ADAPTER_NOT_AVAILABLE');
      if (rowFilter || options.allowedPaths || options.deniedPaths || policy.allowedPaths || policy.deniedPaths ||
          policy.dateField) reject('INVALID_SCHEMA');
    }
    const admission = { maxDataNodes: options.maxDataNodes, maxDatasetBytes: options.maxDatasetBytes,
      maxKeysPerObject: options.maxKeysPerObject, maxBrowserRows: options.maxBrowserRows,
      maxDatasetRows: options.maxDatasetRows ?? options.maxBrowserRows ?? defaultDatasetRows };
    const retained = new Map();
    const copySnapshot = input => {
      const snapshot = admitDataset(input, admission);
      retained.set(snapshot.data, snapshot.bytes - snapshot.omittedBytes);
      return snapshot.data;
    };
    const snapshot = copySnapshot(data ?? (source === 'postgresql' ? [] : undefined));
    const page = currentPage === undefined ? undefined : copySnapshot(currentPage);
    const filtered = filteredData === undefined ? undefined : copySnapshot(filteredData);
    const declared = schema === undefined ? undefined : normalizeSchema(schema, options);
    if (declared) for (const value of [snapshot, page, filtered]) {
      if (value !== undefined) conformToSchema(value, declared);
    }
    const visibleSchema = declared && authorizeSchema(declared, options, policy);
    const stable = !rowFilter && !policy.dateField;
    const policies = [options, policy];
    const restrict = policies.some(item => item.allowedPaths || item.deniedPaths?.length);
    const projected = stable ? [snapshot, page, filtered].map(value => {
      if (value === undefined || !restrict) return value;
      const safe = project(value, { ...options, policies });
      if (safe !== undefined && !retained.has(safe)) retained.set(safe, byteLength(JSON.stringify(safe)));
      return safe;
    }) : undefined;
    const bytes = [...retained.values()].reduce((total, size) => total + size, 0);
    const previous = datasets.get(id);
    const previousBytes = previous?.bytes ?? 0;
    if (retainedBytes - previousBytes + bytes > (options.maxRegistryBytes ?? 104857600)) reject('DATASET_LIMIT_EXCEEDED');
    const snapshotRevision = ++revision;
    const registration = update ? previous.registration : snapshotRevision;
    const protectedMetadata = Boolean(tenantId !== undefined || authorize || authorizationState || rowFilter || policy.dateField || metadataPolicy);
    const entry = { bytes, schema: declared, visibleSchema, projected, id, data: snapshot, policy: structuredClone(policy), scope, version, complete,
      snapshotRevision, registration, authorizationState, metadataPolicy, protectedMetadata,
      source, tenantId, authorize, rowFilter, adapter, currentPage: page, filteredData: filtered, pagination: pagination === undefined ? undefined : project(pagination) };
    datasets.set(id, entry);
    retainedBytes += bytes - previousBytes;
  }

  function lookup(id, context) {
    const dataset = datasets.get(id);
    if (!dataset) reject('ACCESS_DENIED');
    try {
      if ((!dataset.rowFilter || context && typeof context === 'object') &&
          (dataset.tenantId === undefined || context?.tenantId === dataset.tenantId) &&
          (!dataset.authorize || dataset.authorize(context) === true)) {
        if (dataset.adapter) {
          const authorize = dataset.adapter.authorizeDataset ?? dataset.adapter.authorize;
          if (authorize.call(dataset.adapter, { dataset: id, context }) === false) reject('ACCESS_DENIED');
        }
        return dataset;
      }
    } catch {
      // A host authorization failure takes the same public path as a denied lookup.
    }
    reject('ACCESS_DENIED');
  }

  function beginRequest(request) {
    let limit = queryDeadline(options, request.signal);
    limit.check();
    const { dataset: id, context } = request;
    const dataset = lookup(id, context);
    const state = readAuthorizationState(dataset, context);
    if (state?.signal) limit = limit.withAuthorization(state.signal);
    limit.check();
    const { tenantId, authorizationScope } = context ?? {};
    function checkAccess(checkPolicy) {
      limit.check();
      const current = lookup(id, context);
      if (current !== dataset) reject('DATASET_CHANGED');
      checkPolicy?.();
      if (context?.tenantId !== tenantId || context?.authorizationScope !== authorizationScope ||
          readAuthorizationState(current, context)?.revision !== state?.revision) reject('ACCESS_DENIED');
      // Host hooks run synchronously and can invalidate the registration during a check.
      if (datasets.get(id) !== dataset) reject('DATASET_CHANGED');
      limit.check();
    }
    return { dataset, context, tenantId, authorizationScope, authorizationRevision: state?.revision, limit, checkAccess };
  }

  function resolve(request, dataset, check, reference) {
    check();
    const scope = fullHistoryRequested(request.question) ? 'fullHistory' : request.scope ?? dataset.scope;
    const parameters = request.parameters === undefined ? undefined
      : project(request.parameters, { maxDataNodes: options.maxDataNodes, check });
    if (parameters !== undefined && (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))) reject('INVALID_REQUEST');
    if (!scopes.includes(scope)) reject('UNSUPPORTED_SCOPE');
    const database = dataset.source === 'postgresql' ||
      Boolean(dataset.adapter && !dataset.complete && ['entireTable', 'dateRange', 'fullHistory'].includes(scope));
    const selection = { scope, question: request.question, dateRange: parameters?.dateRange, lastMonths: parameters?.lastMonths };
    if (database) {
      if (!['entireTable', 'dateRange', 'fullHistory'].includes(scope)) reject('UNSUPPORTED_SCOPE');
      const databaseRequest = { dataset: dataset.id, context: request.context, ...selection };
      const historicalScope = authorizeDatabase(dataset, databaseRequest);
      if (scope === 'fullHistory' && historicalScope?.mode !== 'fullHistory') reject('ACCESS_DENIED');
      if (!historicalScope && (selection.lastMonths !== undefined || scope === 'dateRange' && !selection.dateRange)) {
        reject('DATE_RANGE_EXCEEDED');
      }
      return { dataset, scope, parameters, database, databaseRequest, historicalScope };
    }
    if (scope === 'fullHistory' && (!dataset.policy.dateField || dataset.policy.allowFullHistory !== true)) reject('ACCESS_DENIED');
    const history = dataset.policy.dateField
      ? resolveHistory(dataset.policy, selection, reference ?? referenceTime(options.referenceClock)) : undefined;
    if (!history && (selection.dateRange !== undefined || selection.lastMonths !== undefined)) reject('DATE_POLICY_REQUIRES_ROWS');
    if (!history && scope === 'dateRange') reject('DATE_RANGE_EXCEEDED');
    const scopedSnapshot = scope === 'currentPage' ? dataset.currentPage : scope === 'filteredData' ? dataset.filteredData : undefined;
    if (scopedSnapshot === undefined && scope !== dataset.scope && !(dataset.complete && ['entireTable', 'dateRange', 'fullHistory'].includes(scope))) {
      reject('UNSUPPORTED_SCOPE');
    }
    if (['entireTable', 'dateRange', 'fullHistory'].includes(scope) && !dataset.complete) reject('ADAPTER_NOT_AVAILABLE');
    if (dataset.projected) {
      const index = scopedSnapshot === undefined ? 0 : scope === 'currentPage' ? 1 : 2;
      return { dataset, scope, data: dataset.projected[index], parameters };
    }
    let data = scopedSnapshot ?? dataset.data;
    if (dataset.rowFilter) {
      if (!Array.isArray(data)) reject('ACCESS_DENIED');
      data = data.filter(row => {
        check();
        try { return dataset.rowFilter(structuredClone(row), request.context) === true; }
        catch { reject('ACCESS_DENIED'); }
      });
    }
    if (history?.window) {
      if (!Array.isArray(data)) reject('DATE_POLICY_REQUIRES_ROWS');
      const path = tokens(dataset.policy.dateField);
      data = data.filter(row => {
        check();
        const time = history.calendar.timestamp(read(row, path));
        return time >= history.window[0] && time < history.window[1];
      });
    }
    data = project(data, { ...options, policies: [options, dataset.policy], check });
    return { dataset, scope, data, parameters, history, historicalScope: history?.scope };
  }

  async function executeDatabase(access, databaseRequest, historicalScope, plan, parameters, format, checkMetadata) {
    const { dataset, limit, checkAccess } = access;
    const historyIdentity = JSON.stringify(historicalScope);
    const check = () => checkAccess(() => {
      checkMetadata?.();
      if (JSON.stringify(authorizeDatabase(dataset, databaseRequest)) !== historyIdentity) reject('ACCESS_DENIED');
    });
    check();
    let value;
    try {
      value = await limit.wait(dataset.adapter.execute({ ...databaseRequest, plan, parameters,
        signal: limit.signal, deadline: limit.ends }));
    } catch (error) {
      check();
      throw error;
    }
    check();
    const result = format(value);
    check();
    return result;
  }

  async function track(request, work) {
    const { requestId } = request;
    if (requestId === undefined) return work(request);
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128 || active.has(requestId)) reject('INVALID_REQUEST');
    if (active.size >= (options.maxActiveRequests ?? 100)) reject('QUERY_TOO_COMPLEX');
    const controller = new AbortController();
    active.set(requestId, controller);
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    try { return await work({ ...request, signal }); }
    finally { active.delete(requestId); }
  }

  return publicMethods({
    ...client,
    getTelemetry: telemetry.read,
    resetTelemetry: telemetry.reset,
    cancel(requestId) {
      const controller = active.get(requestId);
      controller?.abort();
      return controller !== undefined;
    },
    get cacheSize() { return client.cacheSize; },
    registerDataset(input) { storeDataset(input); },
    clearCache: client.clearCache,
    getDataset(id, context) {
      const dataset = lookup(id, context);
      readAuthorizationState(dataset, context);
      const { version, scope, source, complete, pagination } = dataset;
      return { id, version, scope, source, complete, pagination: structuredClone(pagination) };
    },
    updateDataset(id, data) {
      const dataset = datasets.get(id);
      if (!dataset) reject('ACCESS_DENIED');
      storeDataset({ ...dataset, data, currentPage: undefined, filteredData: undefined }, true);
    },
    disposeDataset(id) { retainedBytes -= datasets.get(id)?.bytes ?? 0; datasets.delete(id); },
    clearDatasets() { datasets.clear(); retainedBytes = 0; },
    async ask(data, question, overrides) {
      if (arguments.length !== 1) return observe(() => client.ask(data, question, {
        ...overrides, [observePlanningWork]: telemetry.recordWork
      }));
      return observe(recordExecution => track(data, async data => {
        const access = beginRequest(data);
        const { dataset, context, limit, checkAccess } = access;
        const request = { ...data, context };
        const { question } = request;
        const { scope, data: snapshot, parameters, database, databaseRequest, historicalScope, history } =
          resolve(request, dataset, limit.check);
        const metadata = planningMetadata(dataset, context);
        const metadataIdentity = JSON.stringify(metadata);
        const declared = declaredForPlanning(dataset, metadata);
        const checkMetadata = dataset.metadataPolicy && (() => {
          if (JSON.stringify(planningMetadata(dataset, context)) !== metadataIdentity) {
            reject('ACCESS_DENIED');
          }
        });
        const checkLocalAccess = () => checkAccess(checkMetadata);
        if (database) {
          if (typeof options.planDatabaseQuery !== 'function') reject('ADAPTER_NOT_AVAILABLE');
          const start = performance.now();
          checkLocalAccess();
          if (typeof question !== 'string' || !question.trim() || question.length > 8000) reject('INVALID_REQUEST');
          const requirements = queryRequirements(request.requirements);
          const descriptions = metadata ? metadata.fieldDescriptions : options.fieldDescriptions;
          const intent = recognizeIntent(question, declared, declared && visibleDescriptions(declared, descriptions),
            requirements, parameters);
          if (requirements && intent.unavailable) reject('QUERY_INTENT_MISMATCH');
          let output;
          try {
            output = await limit.wait(options.planDatabaseQuery({
              dataset: dataset.id, question, context, historicalScope, signal: limit.signal,
              ...(requirements && { requirements: structuredClone(requirements) })
            }));
          } catch (error) {
            checkLocalAccess();
            if (isResourceLimitError(error)) throw error;
            reject(isAccessError(error) ? 'ACCESS_DENIED' : 'PROVIDER_UNAVAILABLE');
          }
          checkLocalAccess();
          const planned = validateAuthorizedPlan(executableCandidate(output), {
            ...options, policies: metadata?.allowedPaths ? [options, metadata] : [options],
            timeZone: historicalScope?.timeZone ?? options.timeZone, parameters: parameters ?? {}
          });
          const plan = structuredClone(planned);
          if (plan.version === 2 && plan.dataset !== undefined && plan.dataset !== dataset.id) reject('ACCESS_DENIED');
          if (declared) validatePlanSchema(plan, declared, { ...options, strictSchema: true });
          validateIntent(plan, intent);
          const executionStart = performance.now();
          return executeDatabase(access, databaseRequest, historicalScope, plan, parameters, value => ({
            value: publicValue(value, plan, question, { ...options, check: limit.check }),
            plan: publicPlan(plan), cached: false, dataset: dataset.id,
            datasetVersion: dataset.version, scope, completeness: 'complete',
            metrics: { executionLocation: 'postgresql', planningTimeMs: executionStart - start,
              executionTimeMs: performance.now() - executionStart, elapsedMs: performance.now() - start,
              plannerCalls: null, estimatedInputTokens: null, providerAttempts: [], httpAttempts: null,
              estimatedCostUSD: null, cacheType: null, deduplicated: false } }), checkMetadata);
        }
        const refreshRows = dataset.rowFilter && ((plan, checkFreshIntent) => {
          const { data: fresh } = resolve({ ...request, parameters }, dataset, limit.check, history?.reference);
          const inspection = declared ? { schema: declared, complete: true, mode: 'declared' }
            : inspectProjectedSchema(fresh, { ...options, check: limit.check }, metadata);
          if (options.requireCompleteSchema && !inspection.complete) reject('SCHEMA_INCOMPLETE');
          validatePlanSchema(plan, inspection.schema, {
            ...options, strictSchema: Boolean(metadata?.allowedPaths) || inspection.complete && inspection.mode !== 'sample'
          });
          checkFreshIntent(inspection.schema);
          return fresh;
        });
        let executable, publishPlan;
        const result = await client.ask(snapshot, question, {
          requirements: request.requirements, parameters, signal: limit.signal, datasetId: dataset.id,
          [observePlanningWork]: telemetry.recordWork,
          [inheritedDeadline]: limit,
          [authorizedSnapshot]: { schema: declared, revision: dataset.snapshotRevision, historicalScope, metadata,
            checkAccess: checkLocalAccess, refreshRows,
            onPlan(plan, publish) { executable = plan; publishPlan = publish; }, policies: [options, dataset.policy] },
          [schemaIdentity]: !dataset.rowFilter && !dataset.policy.dateField
            ? JSON.stringify([dataset.snapshotRevision, scope, metadata?.allowedPaths])
            : undefined,
          cache: options.cache !== false && (!dataset.rowFilter || typeof access.authorizationScope === 'string'),
          cacheNamespace: JSON.stringify([options.cacheNamespace, dataset.registration,
            scope, access.tenantId, access.authorizationScope, access.authorizationRevision])
        });
        recordExecution(result);
        if (result.metrics.cacheType !== 'template') {
          result.value = publicValue(result.value, executable, question, { ...options, check: limit.check });
        }
        checkLocalAccess();
        publishPlan?.();
        return { ...result, scope, dataset: dataset.id, datasetVersion: dataset.version,
          completeness: dataset.complete && !['currentPage', 'filteredData'].includes(scope) ? 'complete' : 'scope-only' };
      }));
    },
    execute(request) {
      const start = performance.now();
      const success = result => {
        telemetry.record(start);
        return result;
      };
      const failure = error => {
        telemetry.record(start, undefined, error);
        throw error;
      };
      try {
        const access = beginRequest(request);
        const { dataset, limit, checkAccess } = access;
        const { data, parameters, database, databaseRequest, historicalScope } = resolve(request, dataset, limit.check);
        const plan = validateAuthorizedPlan(request.plan, {
          ...options, policies: [options, dataset.policy], parameters,
          timeZone: historicalScope?.timeZone ?? options.timeZone, check: limit.check
        });
        if (plan.version === 2 && plan.dataset !== undefined && plan.dataset !== request.dataset) reject('ACCESS_DENIED');
        if (database) return executeDatabase(access, databaseRequest, historicalScope, plan, parameters, value => value)
          .then(success, failure);
        if (dataset.visibleSchema) validatePlanSchema(plan, dataset.visibleSchema, { ...options, strictSchema: true });
        checkAccess();
        const result = run(data, plan, { ...options, timeZone: historicalScope?.timeZone ?? options.timeZone, parameters, signal: limit.signal, check: limit.check });
        const value = result !== null && typeof result === 'object' ? structuredClone(result) : result;
        checkAccess();
        return success(value);
      } catch (error) {
        return failure(error);
      }
    }
  }, { registerDataset: 'INVALID_DATASET', getDataset: 'INVALID_REQUEST', updateDataset: 'INVALID_DATASET',
    ask: 'INVALID_REQUEST', execute: 'INVALID_QUERY_PLAN' });
}
