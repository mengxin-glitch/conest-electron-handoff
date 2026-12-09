import {LocalError} from '../../app/local-ipc/turn-wire.mjs';

export {
  LocalError, REQUEST_BYTES, RESPONSE_BYTES, abortable, failure, hasOnly,
  isRecord, readFrames, turnParams, validId, writeFrame,
} from '../../app/local-ipc/turn-wire.mjs';

export const DEFAULT_PROFILE = 'core-api-lab';

export function takeProfile(args) {
  if (!args[0]?.startsWith('--profile=')) return DEFAULT_PROFILE;
  const name = args.shift().slice('--profile='.length);
  if (name !== DEFAULT_PROFILE && (name.length !== 22 || !/^verify-ui-[0-9a-f]{12}$/u.test(name))) {
    throw new LocalError('PROFILE_NOT_ALLOWED', '请选择 core-api-lab 或已初始化的 verify-ui 验收资料。');
  }
  return name;
}
