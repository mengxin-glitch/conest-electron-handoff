import {OneBot, parseSegments, expandForward, forwardNodes} from '../../onebot.mjs';

export const ONEBOT_TASK_ADAPTER = Object.freeze({
  parseSegments,
  expandForward,
  forwardNodes,
  createConnector: options => new OneBot(options),
});

export const qqOneBotFeature = {
  id: 'qq-onebot',
  createService: () => ONEBOT_TASK_ADAPTER,
  taskHandlers: () => ({onebot: ONEBOT_TASK_ADAPTER}),
};
