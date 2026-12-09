import {FamilyRoom} from '../family-room.mjs';
import {familyInstruction} from '../family-policy.mjs';
import {HomeState} from '../home-state.mjs';
import {PluginRegistry} from '../plugin-registry.mjs';
import {PluginRunner} from '../plugin-runner.mjs';
import {StoryWork} from '../story-work.mjs';
import {addStoryCorrections, storyInstruction, storyResponseFormat} from '../story-policy.mjs';
import {MemoryCandidates} from '../memory-candidates.mjs';
import {memoryCandidateInstruction} from '../memory-candidate-policy.mjs';
import {TurnRepairManager} from '../turn-repair.mjs';
import {TurnService} from '../turn-service.mjs';
import {localDesktopReply} from '../quiet-reply.mjs';

const familyFeature = {
  id: 'family',
  property: 'family',
  createService({studio, db}) {
    const family = new FamilyRoom(studio);
    db.groups.family = family;
    return family;
  },
  turnHooks(family) {
    return {
      buildContext(ctx) {
        if (ctx.inputRecord.family) {
          ctx.messages[0].content += familyInstruction(family.turn(ctx.task));
        }
      },
      validateResponse(ctx) {
        if (ctx.inputRecord.family) {
          ctx.result.answer = family.interpret(ctx.task, ctx.result.answer);
        }
      },
    };
  },
  onShutdown(family) {
    family.stop('程序已关闭，接话已停。');
  },
};

const homeFeature = {
  id: 'home',
  property: 'home',
  createService: ({studio}) => new HomeState(studio),
};

const pluginsFeature = {
  id: 'plugins',
  createService({studio}) {
    const plugins = new PluginRegistry(studio);
    studio.plugins = plugins;
    const pluginRunner = new PluginRunner(studio);
    return {plugins, pluginRunner};
  },
  serviceBindings: svc => ({plugins: svc.plugins, pluginRunner: svc.pluginRunner}),
};

const storyFeature = {
  id: 'story',
  property: 'story',
  createService({studio, db}) {
    const story = new StoryWork(studio);
    db.memory.ownerDecisionProfile = () => story.identity();
    return story;
  },
  turnHooks(story) {
    return {
      beforeTurn(ctx) {
        const isStory = ctx.inputRecord.action === 'story_turn';
        ctx.story = isStory;
        if (isStory) {
          ctx.storyContext = story.context(ctx.task);
          ctx.responseFormat = storyResponseFormat;
          ctx.useCurrentCorrections = true;
          ctx.maxHistoryCharsCap = 4000;
          ctx.requiredSources.push(...ctx.storyContext.sources);
          ctx.requireAbortWait = true;
          ctx.skipLocalReply = true;
          ctx.allowLifeCue = true;
          return;
        }
        if (ctx.inputRecord.storyId === null) {
          ctx.excludedHistoryActions = ['story_turn'];
          ctx.excludedMemoryMethods = ['story_progress_choice'];
          return;
        }
        const passive = story.passiveContext(ctx.task);
        if (passive) {
          ctx.passiveStory = passive;
          ctx.controller.storyId = passive.storyId;
          ctx.requiredSources.push(...passive.sources);
          ctx.requireAbortWait = true;
        }
      },
      buildContext(ctx) {
        if (ctx.story && ctx.storyContext) {
          ctx.messages[0].content += '\n' + storyInstruction(ctx.storyContext.state);
          addStoryCorrections(ctx.messages.at(-1), ctx.context.memories);
        }
        if (ctx.passiveStory) {
          ctx.messages[0].content +=
            '\n已有共创状态（本轮不改动计划或稿件）：' +
            JSON.stringify(ctx.passiveStory.state) +
            '。本轮仍按当前聊天或联系要求回应，不能声称已经继续、改稿或保存新作品。若用户暂停、系统保留或角色暂缓/放弃，不催促继续，不把计划当成完成。';
        }
      },
      beforeSubmit(ctx) {
        if (ctx.story) story.guard(ctx.task);
        story.guardPassive(ctx.passiveStory || null);
      },
      validateResponse(ctx) {
        story.guardPassive(ctx.passiveStory || null);
      },
      commitTurn(ctx) {
        if (ctx.story && !ctx.memoryCandidate) {
          ctx.result.answer = story.adopt(ctx.task, ctx.context.id, ctx.result.answer, ctx.requestId).answer;
        }
      },
    };
  },
};

const memoryCandidatesFeature = {
  id: 'memory-candidates',
  property: 'memoryCandidates',
  createService: ({studio}) => new MemoryCandidates(studio),
  turnHooks(memoryCandidates) {
    return {
      beforeTurn(ctx) {
        if (ctx.inputRecord.action !== 'chat_memory_candidate') return;
        memoryCandidates.guard(ctx.task);
        ctx.memoryCandidate = true;
        ctx.requireAbortWait = true;
        ctx.skipLocalReply = true;
      },
      buildContext(ctx) {
        if (ctx.memoryCandidate) {
          ctx.messages[0].content += memoryCandidateInstruction(
            ctx.inputRecord.text,
            ctx.inputRecord.memoryCandidate.format
          );
        }
      },
      beforeSubmit(ctx) {
        if (ctx.memoryCandidate) memoryCandidates.guard(ctx.task);
      },
      commitTurn(ctx) {
        if (ctx.memoryCandidate) {
          ctx.result.answer = memoryCandidates.adopt(ctx.task, ctx.context.id, ctx.result.answer, ctx.requestId);
        }
      },
    };
  },
};

const turnRepairFeature = {
  id: 'turn-repair',
  property: 'turnRepairs',
  createService: ({studio}) => new TurnRepairManager(studio),
};

const turnServiceFeature = {
  id: 'turns',
  property: 'turns',
  createService: ({studio}) => new TurnService(studio),
  turnHooks: () => ({
    beforeTurn(ctx) {
      ctx.localAcknowledgment = localDesktopReply({...ctx.inputRecord, source: ctx.source, room: ctx.room});
    },
  }),
};

export function createBuiltinFeatures() {
  return [
    familyFeature,
    homeFeature,
    pluginsFeature,
    storyFeature,
    memoryCandidatesFeature,
    turnRepairFeature,
    turnServiceFeature,
  ].map(feature => ({...feature, required: true}));
}
