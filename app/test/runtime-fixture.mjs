import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';
// Explicit synthetic permission for old QQ-positive fixtures. Production starts
// with automatic mode disabled; tests for that default do not call this helper.
export function enableSyntheticAutomatic(studio){const policy=structuredClone(MANUAL_RESOURCE_POLICY);policy.automatic=true;studio.db.runtime.budget.save(policy);}
