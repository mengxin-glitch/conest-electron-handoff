import {assertStoryRequest} from '../core/story-work.mjs';
import {readStoryWork, storyHash, storyKeys, storyReceipt, storySetting} from '../core/story-evidence.mjs';

// A restored file has no authority to resume execution. This entry only lets
// the owner find the last saved draft in its original, already-existing chat.
export function archiveStoryStop(studio, args = {}) {
  assertStoryRequest('homeResume', args);
  if (!studio.db.recoveryStatus()?.isolated) return null;
  const {db, memory, withdrawals} = studio.db;
  const find = db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop' AND channel='desktop'");
  const savedOrder = db.prepare("SELECT sequence FROM runtime_order WHERE message_id=? AND kind='message'");
  const source = db.prepare('SELECT status,version,body_hash FROM content_sources WHERE id=?');
  let result = null;
  let order = 0;
  for (const {id: roleId} of studio.family.record()?.members || []) {
    const conversation = find.get(roleId);
    if (!conversation) continue;
    try {
      const scope = memory.scope(roleId, 'desktop');
      if (scope.conversation.id !== conversation.id || scope.scene.kind !== 'private' || !scope.verifiedAudience)
        continue;
      const storyId = storySetting(db, storyKeys.head(conversation.id));
      if (!storyId) continue;
      const work = readStoryWork(db, storyId);
      if (
        work.roleId !== roleId ||
        work.conversationId !== conversation.id ||
        work.sceneId !== scope.sceneId ||
        !work.latestDraftTaskId ||
        work.lastChoice === 'abandon'
      )
        continue;
      const receipt = storyReceipt(db, work.latestDraftTaskId);
      const draft = receipt.event.draft;
      if (
        receipt.event.storyId !== storyId ||
        receipt.event.roleId !== roleId ||
        receipt.event.conversationId !== conversation.id ||
        draft?.number !== work.draftCount
      )
        continue;
      const entry = source.get(draft.sourceId);
      if (
        entry?.status !== 'active' ||
        entry.version !== draft.version ||
        entry.body_hash !== draft.hash ||
        withdrawals.hasLocalEffect('source', draft.sourceId)
      )
        continue;
      const sequence = savedOrder.get(draft.messageId)?.sequence;
      if (!Number.isSafeInteger(sequence) || sequence <= order || !Number.isSafeInteger(receipt.event.created))
        continue;
      order = sequence;
      result = {
        roleId,
        roleName: studio.db.role(roleId).name,
        conversationId: conversation.id,
        storyId,
        version: work.version,
        draftCount: work.draftCount,
        savedAt: receipt.event.created,
        archived: true,
        paused: false,
        rolePaused: work.lastChoice === 'pause',
        token: storyHash(['archive', roleId, conversation.id, storyId, work.version, work.latestDraftTaskId]),
      };
    } catch {
      /* A draft that lacks its owner-view evidence stays out of the foyer. */
    }
  }
  return args.expected && result?.token !== args.expected ? null : result;
}

export function archiveStoryView(studio, args) {
  assertStoryRequest('view', args);
  const data = studio.story.view(args);
  if (!args.resumeToken) return data;
  const stop = archiveStoryStop(studio, {expected: args.resumeToken});
  return {...data, resumeValid: !!stop && stop.roleId === args.roleId && stop.storyId === data.work?.id};
}
