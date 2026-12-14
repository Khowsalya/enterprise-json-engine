import { createHash } from 'node:crypto';
import { domains, seed } from './large-dataset-fixtures.js';
import { fixtureSchema } from './raw-json-comparison.js';
import { authorizedRows, canaries, comparisonData, comparisonWorkloads, fieldDescriptions } from './raw-json-fixtures.js';

export const naturalLanguageArms = ['raw-answer-cold', 'engine-raw-cold', 'registered-cold', 'langchain', 'llamaindex'];
export const arms = [...naturalLanguageArms, 'native', 'langchain-optimized', 'llamaindex-optimized'];
export const limits = Object.freeze({
  maxSnapshotBytes: 32 * 2 ** 20, maxRequestBytes: 512 * 1024, maxResponseBytes: 256 * 1024,
  maxCalls: 15, maxRunCalls: 12_000, maxRunRequestBytes: 128 * 2 ** 20, timeoutMs: 20_000,
  deniedMarkers: ['internalMarker', canaries.field, canaries.row], allowedMarker: canaries.value
});

export function dataset(domain, size) {
  const rows = authorizedRows(comparisonData(domain, size));
  const snapshot = JSON.stringify(rows);
  const schema = fixtureSchema(domain);
  const descriptions = fieldDescriptions(domain);
  return { domain, size, seed, rows, snapshot, datasetBytes: Buffer.byteLength(snapshot), schema, descriptions,
    snapshotHash: createHash('sha256').update(snapshot).digest('hex'), fields: domains[domain] };
}

export function casesFor(domain) {
  return [...comparisonWorkloads(domain), {
    name: 'nested-leaf', question: `In the first record in input order, what is the first tag in detail.tags? Use the ${domain === 'msme' ? 'MSME lending' : 'supply chain'} synthetic report.`,
    plan: { op: 'get', path: 'data[0].detail.tags[0]' }, oracle: rows => rows[0].detail.tags[0]
  }];
}

export const caseInput = workload => ({ workload: workload.name, parameters: workload.parameters ?? {} });

const singleColumn = new Set(['count', 'sum', 'average', 'min', 'max', 'distinct', 'filter-high-match', 'filtered-sum', 'threshold']);
const llamaScalar = new Set(['nested-leaf', 'count', 'min', 'max']);

// This is the predeclared mechanism and evidence envelope, independent of answers.
export function capability(arm, size, workload, runtimeAvailable = true) {
  if (arm === 'native' || arm.startsWith('engine-') || arm === 'registered-cold') {
    return { classification: 'native', mechanism: arm === 'native' ? 'independent JavaScript' : 'validated DSL' };
  }
  if (arm === 'raw-answer-cold') return { classification: 'reasoning', mechanism: 'full snapshot in mock model prompt' };
  if (!runtimeAvailable) return { classification: 'runtime_unavailable', reason: 'competitor runtime unavailable' };
  if (arm === 'llamaindex-optimized') {
    return llamaScalar.has(workload)
      ? { classification: 'native', mechanism: 'default JSONPath processor, synthesis disabled' }
      : { classification: 'unsupported', reason: 'selected path-only profile does not synthesize an answer' };
  }
  if (arm === 'llamaindex') {
    if (workload === 'topK') return { classification: 'native', mechanism: 'JSONPath sort and slice with model shaping the final projection' };
    return llamaScalar.has(workload)
      ? { classification: 'native', mechanism: 'JSONPath scalar operation with synthesis' }
      : { classification: 'reasoning', mechanism: 'JSONPath selection and mock model synthesis' };
  }
  if (workload === 'nested-leaf') return { classification: 'native', mechanism: 'indexed JsonSpec tool lookup with agent final answer' };
  if (arm === 'langchain-optimized') {
    return { classification: 'reasoning', mechanism: 'bounded full-list JsonSpec output and mock model reasoning',
      ...(size > 100 ? { preflight: 'full-list evidence exceeds this profile’s display envelope at this tier' } : {}) };
  }
  if (singleColumn.has(workload)) {
    return { classification: 'reasoning', mechanism: 'indexed JsonSpec reads through end of list and mock model reasoning',
      requiredCalls: size + 3 };
  }
  return { classification: 'unsupported', reason: 'the selected native script has no complete multi-field retrieval path within the default tool and iteration limits' };
}
