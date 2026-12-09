import {
  registerBackupRestoreHook,
  registerDefaultFeature,
  registerSchemaExtension,
  registerTaskAdapter,
} from '../kernel/kernel-hooks.mjs';
import {biliFeature} from './bili/index.mjs';
import {WEB_STUDY_SCHEMA_STEPS, sanitizeWebStudyRestore, webStudyFeature} from './web-study/index.mjs';
import {proactiveContactFeature} from './proactive-contact/index.mjs';
import {GROUP_SIMULATION_SCHEMA_STEP, groupSimulationFeature} from './groups/index.mjs';
import {ONEBOT_TASK_ADAPTER, qqOneBotFeature} from './qq-onebot/index.mjs';

const DEFAULT_FEATURE_MODULES = Object.freeze([
  webStudyFeature,
  biliFeature,
  proactiveContactFeature,
  groupSimulationFeature,
  qqOneBotFeature,
]);

let registered = false;

function registerDefaultCoreFeatures() {
  if (registered) return DEFAULT_FEATURE_MODULES;
  registered = true;
  registerSchemaExtension(GROUP_SIMULATION_SCHEMA_STEP);
  for (const step of WEB_STUDY_SCHEMA_STEPS) {
    registerSchemaExtension(step);
  }
  registerBackupRestoreHook('web-study:restore-isolation', sanitizeWebStudyRestore);
  registerTaskAdapter('onebot', ONEBOT_TASK_ADAPTER);
  for (const feature of DEFAULT_FEATURE_MODULES) {
    registerDefaultFeature(feature);
  }
  return DEFAULT_FEATURE_MODULES;
}

registerDefaultCoreFeatures();
