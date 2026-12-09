import path from 'node:path';
import {createFriendExtensions} from '../friend-extensions.mjs';
import {createFriendActivities} from '../friend-activities.mjs';
import {createRecallAdapter} from '../adapters/recall-adapter.mjs';
import {createWorldAdapter} from '../adapters/world-adapter.mjs';
import {createQqAdapter} from '../adapters/qq-adapter.mjs';

export function createCompleteFriendExtensions(options) {
  const {studio, root, adapters} = options;
  const resourcesPath = path.dirname(root);
  const recall = createRecallAdapter(resourcesPath, {
    execPath: path.join(resourcesPath, 'runtime', 'node', 'node.exe'),
    timeoutMs: 20000,
  });
  studio.recallLab.embedder = recall;
  adapters?.register(recall);
  return createFriendExtensions({
    ...options,
    worldFactory: (s, opts) => createWorldAdapter(s, opts),
    activitiesFactory: createFriendActivities,
    qqFactory: s => createQqAdapter(s),
    recallWorker: recall,
    resourcesPath,
    profileDirectory: options.paths.profile,
  });
}
