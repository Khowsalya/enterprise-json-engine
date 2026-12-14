import { QueryError } from './query-error.js';

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function localParts(formatter, milliseconds) {
  return Object.fromEntries(formatter.formatToParts(milliseconds).map(({ type, value }) => [type, Number(value)]));
}

export function calendarFor(policy) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en', {
      timeZone: policy.timeZone ?? 'Asia/Kolkata', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23'
    });
  } catch {
    throw new QueryError('INVALID_SCHEMA', 'Invalid business timezone');
  }
  function midnight(day) {
    const target = Date.parse(day);
    if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 10) !== day) return NaN;
    if (policy.timeZone === 'UTC') return target;
    let guess = target;
    for (let attempt = 0; attempt < 4; attempt++) {
      const { year, month, day: localDay, hour, minute, second } = localParts(formatter, guess);
      const shift = target - Date.UTC(year, month - 1, localDay, hour, minute, second);
      if (shift === 0) return guess;
      guess += shift;
    }
    // Unrepresentable local midnight, for example a skipped civil date.
    return NaN;
  }
  return {
    parts: value => localParts(formatter, value),
    timestamp(value) {
      if (typeof value !== 'string') return NaN;
      if (dayPattern.test(value)) return midnight(value);
      if (!instantPattern.test(value)) return NaN;
      const time = Date.parse(value);
      const day = value.slice(0, 10);
      const civil = Date.parse(day);
      if (!Number.isFinite(time) || !Number.isFinite(civil) || +value.slice(11, 13) > 23 ||
          new Date(civil).toISOString().slice(0, 10) !== day) return NaN;
      return time;
    }
  };
}