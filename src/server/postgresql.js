import { calendarFor } from '../core/calendar.js';
import { fullHistoryRequested, referenceTime, resolveHistory, validateHistoryPolicy } from '../core/history.js';
import { publicCall } from '../core/query-error.js';
import { byteLength } from '../platform/web.js';
import { validateAuthorizedPlan } from '../core/plan.js';
import { QueryError } from '../core/query-error.js';

const aggregate = { count: 'COUNT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' };
const compare = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function fail(code) { throw new QueryError(code); }
function identifier(name) {
  if (typeof name !== 'string' || !identifierPattern.test(name)) fail('INVALID_SCHEMA');
  return '"' + name + '"';
}

function createPostgresAdapterInternal({
  pool, tables, cancelQuery, referenceClock, maxRows = 1000, maxResultBytes = 1000000, statementTimeoutMs = 5000
} = {}) {
  if (typeof pool?.connect !== 'function' || !tables || typeof tables !== 'object' ||
      !Number.isSafeInteger(maxResultBytes) || maxResultBytes < 1 || !Number.isSafeInteger(maxRows) || maxRows < 1 ||
      !Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 1 || statementTimeoutMs > 2147483647) {
    fail('INVALID_SCHEMA');
  }
  const catalog = new Map(Object.entries(tables).map(([dataset, config]) => {
    if (!config || !Array.isArray(config.columns)) fail('INVALID_SCHEMA');
    const columns = new Map(config.columns.map(name => [name, identifier(name)]));
    if (!columns.size || typeof config.authorize !== 'function') fail('INVALID_SCHEMA');
    const history = { ...config.historicalPolicy, dateField: columns.has(config.dateColumn) ? config.dateColumn : undefined };
    if (config.dateColumn !== undefined) validateHistoryPolicy(history);
    if (config.dateColumnType !== undefined && !['date', 'timestamptz'].includes(config.dateColumnType)) fail('INVALID_SCHEMA');
    return [dataset, {
      ...config, history, columns, rowColumns: config.rowColumns?.slice(),
      table: identifier(config.schema ?? 'public') + '.' + identifier(config.table),
      tenant: identifier(config.tenantColumn),
      date: config.dateColumn === undefined ? null : identifier(config.dateColumn)
    }];
  }));

  function authorizeDataset({ dataset, context }) {
    const table = catalog.get(dataset);
    let tenantId, restrictions;
    try {
      tenantId = context?.tenantId;
      if (!table || typeof tenantId !== 'string' || !tenantId || table.authorize(context) !== true) fail('ACCESS_DENIED');
      if (table.rowConstraints) {
        const rows = table.rowConstraints(context);
        if (!Array.isArray(rows) || !rows.length || rows.length > 32) fail('ACCESS_DENIED');
        restrictions = Array.from(rows, ({ column, value }) => {
          if (!table.rowColumns?.includes(column) ||
              !(value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))) {
            fail('ACCESS_DENIED');
          }
          return { column: identifier(column), value };
        });
      }
    } catch { fail('ACCESS_DENIED'); }
    return { table, tenantId, restrictions };
  }

  function authorizeRequest(request) {
    const access = authorizeDataset(request);
    const { table } = access;
    const { context, dateRange, lastMonths, scope, question } = request;
    let history;
    const full = scope === 'fullHistory' || fullHistoryRequested(question);
    if (table.date) {
      if (full && (table.history.allowFullHistory !== true || table.historyWindow)) fail('ACCESS_DENIED');
      const fallback = table.historyWindow?.(context, dateRange);
      if (table.historyWindow && fallback === undefined) fail('DATE_RANGE_EXCEEDED');
      history = resolveHistory(table.history, { scope, question, dateRange, lastMonths }, referenceTime(referenceClock), fallback);
    } else if (full) fail('ACCESS_DENIED');
    else if (dateRange !== undefined || lastMonths !== undefined || scope === 'dateRange') fail('DATE_RANGE_EXCEEDED');
    return { ...access, history };
  }

  function dateOperand(time, calendar, type) {
    if (type === 'timestamptz') return new Date(time).toISOString();
    const { year, month, day } = calendar.parts(time);
    const localDay = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
    const midnight = calendar.timestamp(localDay);
    if (!Number.isFinite(midnight)) fail('DATE_RANGE_EXCEEDED');
    if (midnight === time) return localDay;
    // A DATE represents local midnight. Round both half-open boundaries up.
    return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  }

  function compile(request) {
    const { dataset, plan, parameters } = request;
    const { table, history, tenantId, restrictions } = authorizeRequest(request);
    const calendar = history?.calendar ?? calendarFor({ timeZone: 'UTC' });
    validateAuthorizedPlan(plan, { timeZone: history?.scope.timeZone ?? 'UTC', parameters: parameters ?? {} },
      'ACCESS_DENIED', path => path.length === 0 || /^\d+$/.test(path[0]) &&
        (path.length === 1 || path.length === 2 && table.columns.has(path[1])));
    if (plan.version === 2 && plan.dataset !== undefined && plan.dataset !== dataset) fail('ACCESS_DENIED');
    const values = [];
    const bind = value => { values.push(value); return '$' + values.length; };
    let visible = new Set(table.columns.keys());
    const column = name => {
      if (!visible.has(name)) fail('ACCESS_DENIED');
      return identifier(name);
    };
    const constraints = [table.tenant + ' = ' + bind(tenantId)];
    for (const { column, value } of restrictions ?? []) {
      constraints.push(column + ' IS NOT DISTINCT FROM ' + bind(value));
    }
    function boundDate(time, type) {
      return bind(dateOperand(time, calendar, type)) + '::' + type;
    }
    const historyType = table.dateColumnType ?? 'timestamptz';
    if (history?.window) {
      constraints.push(table.date + ' >= ' + boundDate(history.window[0], historyType),
        table.date + ' < ' + boundDate(history.window[1], historyType));
    }
    const whitelist = [...table.columns.values()].join(', ');
    let query = 'SELECT ' + whitelist + ' FROM ' + table.table + ' WHERE ' + constraints.join(' AND ');
    let scalar = false;
    let ordering = '';
    let limit;
    const wrap = (select, suffix = '') => 'SELECT ' + select + ' FROM (' + query + ') AS source' + suffix;
    const expression = ({ op, field }) => {
      if (!Object.hasOwn(aggregate, op)) fail('UNSUPPORTED_OPERATION');
      if (op === 'count' && field === undefined) return 'COUNT(*)';
      const value = column(field);
      const sql = aggregate[op] + '(' + value + ')';
      return op === 'sum' ? 'COALESCE(' + sql + ', 0)' : sql;
    };
    const filter = (field, op, value) => {
      const left = column(field);
      if (op === 'eq') return left + ' IS NOT DISTINCT FROM ' + bind(value);
      if (op === 'neq') return left + ' IS DISTINCT FROM ' + bind(value);
      if (Object.hasOwn(compare, op)) {
        if (!Number.isFinite(value)) fail('INVALID_QUERY_PLAN');
        return 'COALESCE(' + left + ' ' + compare[op] + ' ' + bind(value) + ', FALSE)';
      }
      if (op === 'isNull' || op === 'isNotNull') return left + (op === 'isNull' ? ' IS NULL' : ' IS NOT NULL');
      if (op === 'dateRange') {
        const [start, end] = value.map(calendar.timestamp);
        const type = left === table.date ? historyType : 'timestamptz';
        return 'COALESCE((' + left + ' >= ' + boundDate(start, type) + ' AND ' + left + ' < ' + boundDate(end, type) + '), FALSE)';
      }
      if (op === 'between') {
        const [start, end] = value;
        return 'COALESCE((' + left + ' >= ' + bind(start) + ' AND ' + left + ' <= ' + bind(end) + '), FALSE)';
      }
      fail('UNSUPPORTED_OPERATION');
    };
    function predicate(rule) {
      if (rule.operator === 'NOT') return 'NOT (' + predicate(rule.conditions[0]) + ')';
      if (rule.operator === 'AND' || rule.operator === 'OR') {
        return '(' + rule.conditions.map(predicate).join(' ' + rule.operator + ' ') + ')';
      }
      const value = rule.parameter === undefined ? rule.value
        : Object.getOwnPropertyDescriptor(parameters ?? {}, rule.parameter)?.value;
      if (rule.parameter !== undefined && value === undefined) fail('INVALID_QUERY_PLAN');
      if (!['between', 'dateRange', 'isNull', 'isNotNull'].includes(rule.operator) &&
          !(value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value))) {
        fail('INVALID_QUERY_PLAN');
      }
      return filter(rule.field, rule.operator, value);
    }

    if (plan.version !== 2) {
      if (plan.path !== 'data') fail('UNSUPPORTED_OPERATION');
      if (plan.filters?.length) query = wrap('*', ' WHERE ' +
        plan.filters.map(rule => filter(rule.field, rule.op, rule.value)).join(' AND '));
      if (Object.hasOwn(aggregate, plan.op)) {
        query = wrap(expression(plan) + ' AS value');
        scalar = true;
      } else if (plan.op === 'filter' && plan.field !== undefined) fail('UNSUPPORTED_OPERATION');
    } else {
      // Push down stages only when the translated query can preserve their ordering contract.
      for (const stage of plan.pipeline) {
        if (scalar || (ordering || limit !== undefined) && stage.op !== 'limit') fail('UNSUPPORTED_OPERATION');
        switch (stage.op) {
          case 'get':
            if (stage.path !== 'data') fail('UNSUPPORTED_OPERATION');
            break;
          case 'filter':
            query = wrap('*', ' WHERE ' + predicate(stage));
            break;
          case 'groupBy': {
            const key = column(stage.field);
            query = wrap([key, ...stage.aggregations.map(item =>
              expression(item) + ' AS ' + identifier(item.as))].join(', '), ' GROUP BY ' + key);
            visible = new Set([stage.field, ...stage.aggregations.map(item => item.as)]);
            break;
          }
          case 'select':
            query = wrap(stage.fields.map(column).join(', '));
            visible = new Set(stage.fields);
            break;
          case 'sort':
          case 'topK':
          case 'bottomK': {
            const key = column(stage.field);
            ordering = ' ORDER BY ' + key +
              (stage.direction === 'desc' || stage.op === 'topK' ? ' DESC' : ' ASC') +
              ' NULLS LAST';
            if (stage.op !== 'sort') limit = stage.value;
            break;
          }
          case 'limit': limit = Math.min(limit ?? Infinity, stage.value); break;
          default:
            query = wrap(expression(stage) + ' AS value');
            scalar = true;
        }
      }
    }
    const capped = 'SELECT * FROM (' + query + ') AS result' + ordering +
      ' LIMIT ' + bind(Math.min(limit ?? Infinity, maxRows + 1));
    return { text: capped, values, scalar };
  }

  async function execute(request) {
    const compiled = compile(request);
    const remaining = () => {
      if (request.signal?.aborted) fail('QUERY_CANCELLED');
      const timeout = Math.floor(Math.min(statementTimeoutMs, (request.deadline ?? Infinity) - performance.now()));
      if (timeout < 1) fail('QUERY_TIMEOUT');
      return timeout;
    };
    remaining();
    if (request.signal?.aborted) fail('QUERY_CANCELLED');
    let connection;
    let discard = false;
    try {
      connection = await pool.connect();
      if (request.signal?.aborted) fail('QUERY_CANCELLED');
      await connection.query('BEGIN READ ONLY');
      await connection.query({
        text: "SELECT set_config('statement_timeout', $1, true)", values: [String(remaining())]
      });
      let result;
      let cancellation;
      const cancel = () => {
        if (cancelQuery) cancellation = Promise.resolve().then(() => cancelQuery(connection)).catch(() => {});
      };
      remaining();
      request.signal?.addEventListener('abort', cancel, { once: true });
      try {
        result = await connection.query({ text: compiled.text, values: compiled.values });
      } finally {
        request.signal?.removeEventListener('abort', cancel);
        await cancellation;
      }
      if (request.signal?.aborted) fail('QUERY_CANCELLED');
      if (result.rows.length > maxRows || byteLength(JSON.stringify(result.rows)) > maxResultBytes) fail('RESULT_LIMIT_EXCEEDED');
      await connection.query('COMMIT');
      return compiled.scalar ? result.rows[0]?.value ?? null : result.rows;
    } catch (error) {
      if (connection) {
        try { await connection.query('ROLLBACK'); }
        catch { discard = true; }
      }
      if (error instanceof QueryError) throw error;
      if (request.signal?.aborted) fail('QUERY_CANCELLED');
      if (error.code === '57014') fail('EXECUTION_TIMEOUT');
      fail('ADAPTER_NOT_AVAILABLE');
    } finally {
      connection?.release(discard);
    }
  }

  return { authorizeDataset: publicCall(request => { authorizeDataset(request); }, 'ACCESS_DENIED'),
    authorize: publicCall(request => authorizeRequest(request).history?.scope, 'ACCESS_DENIED'),
    compile: publicCall(compile, 'INVALID_QUERY_PLAN'), execute: publicCall(execute, 'ADAPTER_NOT_AVAILABLE') };
}
export const createPostgresAdapter = publicCall(createPostgresAdapterInternal, 'INVALID_OPTION');
