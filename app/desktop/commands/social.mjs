export function createSocialCommands({studio}) {
  const requireSimulation = () => {
    if (!studio.simulation) throw Error('当前资料没有可信离线演练环境');
    return studio.simulation;
  };

  return {
    'story.view': args => studio.story.view(args),
    'story.homeResume': args => studio.story.homeResume(args),
    'story.start': args => studio.story.start(args),
    'story.control': args => studio.story.control(args),
    'story.draft': args => studio.story.draft(args),
    'contact.status': args => studio.contacts.status(args.roleId),
    'contact.budget': args => studio.contacts.configureManualBudget(args),
    'contact.save': args => studio.contacts.configure(args),
    'contact.dnd': args => studio.contacts.dnd(args),
    'contact.review': args => studio.contacts.review(args),
    'family.view': args => studio.family.view(args.mode, args.before ?? null),
    'family.setup'(args) {
      const existing = studio.family.record();
      studio.family.ensure(args.choices);
      const result = studio.family.view(args.mode);
      if (!existing) studio.update();
      return result;
    },
    'family.mode': args => studio.family.switchMode(args.mode),
    'family.send': args => studio.family.start(args),
    'family.stop': () => studio.family.stop(),
    'family.notes': args => studio.family.notes.view(args.before ?? null),
    'family.note.view': args => ({
      book: studio.family.notes.scope(),
      note: args.id ? studio.family.notes.record(args.id) : null,
    }),
    'family.note.source'(args) {
      const note = studio.family.notes.record(args.id);
      const source = studio.db.memory.inspectSourceForOwner(note.roleId, note.room, note.sourceIds.at(-1));
      return {note, source: {...source, noteVersion: note.version}};
    },
    'family.note.save': args => studio.family.notes.save(args),
    'family.note.remove': args => studio.family.notes.remove(args),
    'simulation.status': args => requireSimulation().status(args.sceneId),
    'simulation.message': args =>
      requireSimulation().inject({sceneId: args.sceneId, senderId: args.senderId, content: args.content}),
    'simulation.members'(args) {
      const simulation = requireSimulation();
      simulation.assertActive();
      const result = simulation.network.setMembers(simulation.plan(args.sceneId).group_id, args.members);
      studio.update();
      return result;
    },
    'simulation.ingress': args => requireSimulation().rearm(args.sceneId, {ingressSelfId: args.selfId}),
    'group.list': () => studio.db.groups.list(),
    'group.create'(args) {
      const result = studio.db.groups.create({
        name: args.name,
        roleIds: args.roleIds,
        cooldownMs: args.cooldownMs,
        unaddressed: args.unaddressed,
      });
      studio.update();
      return result;
    },
    'group.view': args => ({
      space: studio.db.groups.space(args.sceneId),
      participants: studio.db.groups.list().find(g => g.scene_id === args.sceneId)?.participants || [],
      posts: studio.db.groups.publicHistory(args.sceneId),
    }),
    'group.send': args =>
      studio.groupChat({sceneId: args.sceneId, content: args.content, targetRoleId: args.targetRoleId || null}),
    'group.update'(args) {
      const result = studio.db.groups.update({sceneId: args.sceneId, roleIds: args.roleIds, state: args.state});
      studio.cancelInvalidated();
      studio.update();
      return result;
    },
    'group.participant.ownerInfo': args => studio.db.groups.participantOwnerInfo(args.sceneId, args.roleId),
    'group.intro.preview': args =>
      studio.db.groups.previewIntro({
        sceneId: args.sceneId,
        roleId: args.roleId,
        body: args.body,
        expected: args.expected,
      }),
    'group.intro.publish'(args) {
      const result = studio.db.groups.publishIntro({id: args.id, reviewHash: args.reviewHash});
      studio.cancelInvalidated();
      studio.update();
      return result;
    },
    'group.participant'(args) {
      const result = studio.db.groups.setParticipant({
        sceneId: args.sceneId,
        roleId: args.roleId,
        participating: args.participating,
        topics: args.topics,
        publicIntro: args.publicIntro,
      });
      studio.cancelInvalidated();
      studio.update();
      return result;
    },
    'group.post.withdraw'(args) {
      const result = studio.db.groups.withdrawPost(args.sceneId, args.id);
      studio.cancelInvalidated();
      studio.update();
      return result;
    },
    'group.share.propose'(args) {
      const result = studio.db.groups.propose({
        roleId: args.roleId,
        memoryId: args.memoryId,
        memoryVersionId: args.memoryVersionId,
        sceneId: args.sceneId,
        summary: args.summary,
      });
      studio.update();
      return result;
    },
    'group.share.approve'(args) {
      const result = studio.db.groups.approve({id: args.id, revision: args.revision, reviewHash: args.reviewHash});
      studio.update();
      return result;
    },
    'group.share.revoke'(args) {
      const result = studio.db.groups.revoke(args.id);
      studio.cancelInvalidated();
      studio.update();
      return result;
    },
    'group.share.ownerList': args => studio.db.groups.shareList(args.sceneId),
  };
}
