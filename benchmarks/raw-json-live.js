import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryError } from '../src/server/index.js';
import { domains } from './large-dataset-fixtures.js';
import { comparisonSizes, comparisonWorkloads } from './raw-json-fixtures.js';
import { matchedColdComparisons, runComparison, saveReport, summarize, test10fRequestLimits } from './raw-json-comparison.js';

export function createLiveBudget(limits, pricing) {
  if (limits.maxCostUSD !== undefined && !pricing) throw new Error('A live cost ceiling requires input and output pricing.');
  const used = { requests: 0, input: 0, output: 0, estimatedCostUSD: 0 };
  const reserveCost = (input, output) => pricing
    ? (input * Math.max(pricing.inputPerMillion, pricing.cachedInputPerMillion ?? 0) + output * pricing.outputPerMillion) / 1e6 : 0;
  let stopped = false, reason;
  function deny(code, skipReason, stop = false) {
    reason = skipReason;
    stopped ||= stop;
    throw new QueryError(code);
  }
  return {
    get stopped() { return stopped || used.requests >= limits.maxRequests; },
    get skipReason() { return reason; },
    clearSkip() { reason = undefined; },
    report() { return { ...used, estimatedCostUSD: pricing ? used.estimatedCostUSD : null, stopped: this.stopped }; },
    reserve(attempt, output) {
      if (this.stopped) deny('AI_CALL_BUDGET_EXCEEDED', 'global request budget exhausted', true);
      // One unit per UTF-8 prompt byte is a deliberately conservative preflight
      // estimate. The response supplies actual usage when Gemini reports it.
      const input = attempt.promptBytes;
      if (attempt.requestBytes > limits.maxRequestBytes || input > limits.maxInputTokens || output > limits.maxOutputTokens) {
        deny('TOKEN_BUDGET_EXCEEDED', 'request exceeds per-call byte or token preflight limit');
      }
      if (used.input + input > limits.maxTotalInputTokens || used.output + output > limits.maxTotalOutputTokens) {
        deny('TOKEN_BUDGET_EXCEEDED', 'request would exceed the remaining global token budget');
      }
      const cost = reserveCost(input, output);
      if (limits.maxCostUSD !== undefined && used.estimatedCostUSD + cost > limits.maxCostUSD) {
        deny('COST_BUDGET_EXCEEDED', 'request would exceed the estimated cost ceiling');
      }
      used.requests++;
      used.input += input;
      used.output += output;
      used.estimatedCostUSD += cost;
      return { input, output, cost };
    },
    reconcile(reserved, attempt) {
      used.input += (attempt.input ?? reserved.input) - reserved.input;
      used.output += (attempt.output ?? reserved.output) - reserved.output;
      used.estimatedCostUSD += (attempt.estimatedCostUSD ?? reserved.cost) - reserved.cost;
      if ((attempt.input ?? 0) > limits.maxInputTokens || (attempt.output ?? 0) > limits.maxOutputTokens ||
          used.input > limits.maxTotalInputTokens || used.output > limits.maxTotalOutputTokens) {
        deny('TOKEN_BUDGET_EXCEEDED', 'provider-reported usage exceeded a token limit', true);
      }
      if (limits.maxCostUSD !== undefined && used.estimatedCostUSD > limits.maxCostUSD) {
        deny('COST_BUDGET_EXCEEDED', 'provider-reported usage exceeded the estimated cost ceiling', true);
      }
    }
  };
}

export function liveConfig(argv, env) {
  const options = Object.fromEntries(argv.map(value => value.split('=', 2)));
  const targetedOptions = ['--test-10f', '--capture-synthetic-plans', '--live', '--output'];
  const known = new Set([...targetedOptions, '--sizes', '--domains', '--queries', '--workloads', '--allow-large', '--answer-cache']);
  if (Object.keys(options).some(key => !known.has(key))) throw new Error('Unknown live benchmark option.');
  const targeted = Object.hasOwn(options, '--test-10f');
  const test10f = options['--test-10f'];
  if (targeted && (!Object.hasOwn(test10fRequestLimits, test10f) ||
      Object.keys(options).some(key => !targetedOptions.includes(key)))) {
    throw new Error('Use --test-10f=single-attempt or --test-10f=bounded-correction with the fixed Test 10F workload.');
  }
  const captureSyntheticPlans = Object.hasOwn(options, '--capture-synthetic-plans');
  if (captureSyntheticPlans && (!targeted || options['--capture-synthetic-plans'] !== undefined)) {
    throw new Error('Candidate diagnostics require the --capture-synthetic-plans flag with Test 10F.');
  }
  const integer = (value, fallback, maximum) => {
    const number = value === undefined ? fallback : Number(value);
    if (!Number.isSafeInteger(number) || number < 1 || number > maximum) throw new Error('Invalid positive live benchmark limit.');
    return number;
  };
  const optionalPrice = key => {
    if (env[key] === undefined || env[key] === '') return undefined;
    const price = Number(env[key]);
    if (!Number.isFinite(price) || price < 0) throw new Error('Invalid benchmark pricing or cost ceiling.');
    return price;
  };
  const sizes = targeted ? [100] : [...new Set((options['--sizes'] ?? '10,100').split(',').map(Number))];
  if (sizes.some(size => !comparisonSizes.includes(size) || size > 1000 && !Object.hasOwn(options, '--allow-large'))) {
    throw new Error('Use 10, 100, or 1000 rows, or explicitly pass --allow-large for 10000 or 100000.');
  }
  const selectedDomains = targeted ? ['supply'] : [...new Set((options['--domains'] ?? 'msme,supply').split(','))];
  if (selectedDomains.some(domain => !Object.hasOwn(domains, domain))) throw new Error('Use the msme or supply domain.');
  const workloadNames = targeted ? ['average'] : options['--workloads']?.split(',');
  const allowedWorkloads = comparisonWorkloads('msme').map(item => item.name);
  if (workloadNames?.some(name => !allowedWorkloads.includes(name))) throw new Error('Unknown workload name.');
  const inputPerMillion = optionalPrice('EJE_GEMINI_INPUT_USD_PER_MILLION');
  const outputPerMillion = optionalPrice('EJE_GEMINI_OUTPUT_USD_PER_MILLION');
  const cachedInputPerMillion = optionalPrice('EJE_GEMINI_CACHED_INPUT_USD_PER_MILLION');
  if ((inputPerMillion === undefined) !== (outputPerMillion === undefined) ||
      cachedInputPerMillion !== undefined && inputPerMillion === undefined) throw new Error('Supply both input and output pricing.');
  const pricing = inputPerMillion !== undefined ? { inputPerMillion, outputPerMillion, cachedInputPerMillion } : undefined;
  const requestLimit = targeted ? test10fRequestLimits[test10f] : undefined;
  const configuredRequests = integer(env.EJE_LIVE_MAX_REQUESTS, requestLimit ?? 12, 1000);
  const maxOutputTokens = integer(env.EJE_LIVE_MAX_OUTPUT_TOKENS, 1024, 65536);
  const limits = {
    maxRequests: targeted ? Math.min(configuredRequests, requestLimit) : configuredRequests,
    maxRequestBytes: integer(env.EJE_LIVE_MAX_REQUEST_BYTES, 49152, 5_000_000),
    maxInputTokens: integer(env.EJE_LIVE_MAX_INPUT_TOKENS, 32768, 2_000_000),
    maxOutputTokens,
    maxTotalInputTokens: integer(env.EJE_LIVE_MAX_TOTAL_INPUT_TOKENS, 150_000, 10_000_000),
    maxTotalOutputTokens: integer(env.EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS, targeted ? requestLimit * maxOutputTokens : 12_288, 1_000_000),
    maxCostUSD: optionalPrice('EJE_LIVE_MAX_COST_USD')
  };
  if (targeted && (configuredRequests < requestLimit || limits.maxTotalOutputTokens < requestLimit * maxOutputTokens)) {
    throw new Error('Test 10F requires a global request and output budget that covers the configured cold attempts.');
  }
  return { sizes, selectedDomains, workloadNames, queryCount: integer(options['--queries'], 1, allowedWorkloads.length),
    timeoutMs: integer(env.EJE_LIVE_TIMEOUT_MS, 15_000, 120_000), pricing, limits,
    answerCache: Object.hasOwn(options, '--answer-cache'),
    ...(targeted && { test10f, captureSyntheticPlans }),
    output: options['--output'] ?? (targeted ? `release/test-10f-live-${test10f}.json` : 'release/test-10-live.json') };
}

async function main(argv) {
  if (!argv.includes('--live')) {
    console.log('Owner-run Gemini benchmark. Pass --live explicitly. See docs/BENCHMARKS.md for settings.');
    return;
  }
  let options, budget;
  try {
    options = liveConfig(argv, process.env);
    budget = createLiveBudget(options.limits, options.pricing);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL;
  if (!apiKey || !model) {
    console.error('Set GEMINI_API_KEY and GEMINI_MODEL in the owner environment.');
    process.exitCode = 1;
    return;
  }
  const cases = [];
  for (const size of options.sizes) for (const domain of options.selectedDomains) {
    cases.push(await runComparison({ ...options, size, domain, apiKey, model, transport: fetch, budget,
      maxOutputTokens: options.limits.maxOutputTokens }));
  }
  await saveReport(options.output, { mode: 'live-gemini', model, tokenMethod: 'Gemini reported usage; unavailable fields are null',
    ...options, budget: budget.report(), cases, summary: summarize(cases.flatMap(item => item.results)),
    ...(!options.test10f && { matchedCold: matchedColdComparisons(cases) }) }, { exclusive: Boolean(options.test10f) });
  console.log('Gemini comparison report written.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch {
    console.error('The live benchmark could not finish or write its report.');
    process.exitCode = 1;
  }
}
