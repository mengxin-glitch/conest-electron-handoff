import {scopeMethods} from './memory/scope.mjs';
import {personaMethods} from './memory/persona.mjs';
import {provenanceMethods} from './memory/provenance.mjs';
import {recordWriteMethods} from './memory/record-writes.mjs';
import {recordLifecycleMethods} from './memory/record-lifecycle.mjs';
import {recallMethods} from './memory/recall.mjs';
import {contextBuildMethods} from './memory/context-build.mjs';
import {contextVerifyMethods} from './memory/context-verify.mjs';

function attachMethods(target, ...groups) {
  for (const group of groups) {
    for (const [name, fn] of Object.entries(group)) {
      if (Object.hasOwn(target, name)) throw new Error(`Duplicate MemoryStore method: ${name}`);
      Object.defineProperty(target, name, {value: fn, writable: true, configurable: true, enumerable: false});
    }
  }
}

/** Trusted local service only. No instance or low-level methods are exposed to a model. */
export class MemoryStore {
  constructor(db) {
    this.db = db;
  }
}

attachMethods(
  MemoryStore.prototype,
  scopeMethods,
  personaMethods,
  provenanceMethods,
  recordWriteMethods,
  recordLifecycleMethods,
  recallMethods,
  contextBuildMethods,
  contextVerifyMethods
);
