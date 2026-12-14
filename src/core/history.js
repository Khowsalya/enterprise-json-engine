import { calendarFor } from './calendar.js';
import { QueryError } from './query-error.js';

const dateString = (year, month, day = 1) => new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
const monthNames = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

export function fullHistoryRequested(question) {
  return typeof question === 'string' &&
    /\b(?:full history|entire history|all history|all[- ]time|since inception|since the beginning|across all years)\b/i.test(question);
}

export function referenceTime(clock = Date.now) {
  const value = clock();
  if (!Number.isSafeInteger(value) || !Number.isFinite(+new Date(value))) throw new QueryError('INVALID_OPTION');
  return value;
}

export function validateHistoryPolicy(policy) {
  calendarFor(policy);
  const maximum = policy.maxWindowMonths ?? 24;
  const defaultMonths = policy.defaultWindowMonths ?? Math.min(6, maximum);
  const fiscalMonth = policy.fiscalYearStartMonth ?? 4;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 120 ||
      !Number.isSafeInteger(defaultMonths) || defaultMonths < 1 || defaultMonths > maximum ||
      !Number.isInteger(fiscalMonth) || fiscalMonth < 1 || fiscalMonth > 12 ||
      policy.allowFullHistory !== undefined && typeof policy.allowFullHistory !== 'boolean') {
    throw new QueryError('INVALID_SCHEMA', 'Invalid historical policy');
  }
}

function infer(question, year, month, fiscalMonth, reference) {
  if (typeof question !== 'string') return {};
  const between = /\bbetween (\d{4}-\d{2}-\d{2}) and (\d{4}-\d{2}-\d{2})\b/i.exec(question);
  if (between) return { dateRange: between.slice(1) };
  const months = /\blast (\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) months?\b/i.exec(question);
  if (months) return { lastMonths: Number(months[1]) || monthNames.indexOf(months[1].toLowerCase()) + 1 };
  const relative = /\b(last month|last year|this financial year)\b/i.exec(question)?.[1].toLowerCase();
  if (relative === 'last month') return { dateRange: [dateString(year, month - 1), dateString(year, month)] };
  if (relative === 'last year') return { dateRange: [dateString(year - 1, 0), dateString(year, 0)] };
  if (relative === 'this financial year') return {
    allowEmpty: true, dateRange: [dateString(month < fiscalMonth ? year - 1 : year, fiscalMonth), new Date(reference).toISOString()]
  };
  return {};
}

export function resolveHistory(policy, request, reference, fallbackRange) {
  const { scope, question } = request;
  const timeZone = policy.timeZone ?? 'Asia/Kolkata';
  const calendar = calendarFor({ timeZone });
  const { year, month: localMonth, day } = calendar.parts(reference);
  const month = localMonth - 1;
  let allowEmpty = false;
  let { dateRange, lastMonths } = request;
  const full = scope === 'fullHistory' || fullHistoryRequested(question);
  const fail = () => { throw new QueryError('DATE_RANGE_EXCEEDED'); };
  if (full && policy.allowFullHistory !== true) throw new QueryError('ACCESS_DENIED');
  if (dateRange !== undefined && lastMonths !== undefined || full && (dateRange !== undefined || lastMonths !== undefined)) fail();
  if (!full && dateRange === undefined && lastMonths === undefined) {
    ({ dateRange, lastMonths, allowEmpty } = infer(question, year, month, (policy.fiscalYearStartMonth ?? 4) - 1, reference));
  }
  const maximum = policy.maxWindowMonths ?? 24;
  const months = lastMonths ?? policy.defaultWindowMonths ?? Math.min(6, maximum);
  const monthsBefore = count => calendar.timestamp(dateString(year, month - count,
    Math.min(day, new Date(Date.UTC(year, month - count + 1, 0)).getUTCDate())));
  const floor = monthsBefore(maximum);
  if (!full && !Number.isFinite(floor)) fail();
  function parse(range, empty = false) {
    if (!Array.isArray(range) || range.length !== 2) fail();
    const lower = calendar.timestamp(Object.getOwnPropertyDescriptor(range, '0')?.value);
    const upper = calendar.timestamp(Object.getOwnPropertyDescriptor(range, '1')?.value);
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower < floor || upper > reference || upper < lower || upper === lower && !empty) fail();
    return [lower, upper];
  }
  let window;
  if (!full) {
    if (!Number.isSafeInteger(months) || months < 1 || months > maximum) fail();
    if (dateRange !== undefined) window = parse(dateRange, allowEmpty);
    else if (lastMonths === undefined && fallbackRange !== undefined) window = parse(fallbackRange);
    else if (scope === 'dateRange' && lastMonths === undefined) fail();
    else {
      window = [monthsBefore(months), reference];
      if (!Number.isFinite(window[0])) fail();
    }
    if (fallbackRange !== undefined) {
      const [lower, upper] = parse(fallbackRange);
      if (window[0] < lower || window[1] > upper) fail();
    }
  }
  return { calendar, window, reference, scope: {
    mode: full ? 'fullHistory' : dateRange !== undefined ? 'dateRange' : 'rolling',
    timeZone, referenceDate: dateString(year, month, day),
    ...(policy.dateField === undefined ? {} : { dateField: policy.dateField })
  } };
}
