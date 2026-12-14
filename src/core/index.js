import { publicCall } from './query-error.js';
import { getSchema as infer, inspectSchema as inspect } from './schema.js';
import { resolvePath as resolve } from './path.js';
import { executePlan as execute, validatePlan as validate, validatePlanAgainstSchema as validateShape } from './plan.js';
import { parseCsv as csv, parseJson as json, loadExcel as excel } from './loaders.js';

export const getSchema = publicCall(infer, 'INVALID_SCHEMA');
export const inspectSchema = publicCall(inspect, 'INVALID_SCHEMA');
export const resolvePath = publicCall(resolve, 'INVALID_PATH');
export const executePlan = publicCall(execute, 'INVALID_QUERY_PLAN');
export const validatePlan = publicCall(validate, 'INVALID_QUERY_PLAN');
export const validatePlanAgainstSchema = publicCall(validateShape, 'INVALID_SCHEMA');
export const parseCsv = publicCall(csv, 'INVALID_DATA');
export const parseJson = publicCall(json, 'INVALID_DATA');
export const loadExcel = publicCall(excel, 'INVALID_DATA');
export { QueryError } from './query-error.js';