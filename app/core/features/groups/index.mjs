import {GroupSimulation} from '../../group-simulation.mjs';
import {
  SIMULATION_SCHEMA_SQL,
  SIMULATION_TABLE_COLUMNS,
  migrateSimulationRegistry,
} from '../../group-simulation-schema.mjs';
import {bindOfflineEnvironment} from '../../offline-environment.mjs';

export const GROUP_SIMULATION_SCHEMA_STEP = Object.freeze({
  version: 7,
  sql: SIMULATION_SCHEMA_SQL,
  columns: SIMULATION_TABLE_COLUMNS,
  stepName: '6→7:offline-group-ingress',
  migrate: migrateSimulationRegistry,
});

export const groupSimulationFeature = {
  id: 'groups',
  property: 'simulation',
  migrations: [GROUP_SIMULATION_SCHEMA_STEP],
  backupTables: Object.keys(SIMULATION_TABLE_COLUMNS),
  createService({studio, options}) {
    if (!options?.offlineEnvironment) return null;
    const entry = bindOfflineEnvironment(options.offlineEnvironment, studio);
    studio.model = entry.model;
    return new GroupSimulation(studio, entry);
  },
  onSnapshot(simulation, snapshot) {
    if (simulation?.active()) snapshot.offline.active = true;
  },
  onShutdown(simulation) {
    simulation?.shutdown();
  },
};
