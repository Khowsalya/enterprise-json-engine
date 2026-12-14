import { publicCall } from '../core/query-error.js';
import {attachDatasets} from '../core/dataset.js';
import {createCoreClient} from '../core/client.js';
import {createProviderAdapter} from '../adapter.js';
export * from '../core/index.js';
export * from '../adapter.js';
export const createJsonQueryClient = publicCall((options = {}) => attachDatasets(createCoreClient(options, createProviderAdapter),options), 'INVALID_OPTION');
export const askJson = createJsonQueryClient().ask;
export {createPlannerHandler} from './planner.js';
