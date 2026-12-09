const BILI_VIEW_ACTIONS = ['open', 'mode', 'navigate', 'observe', 'close', 'capture', 'preview', 'feedback'];
const BILI_PUBLISH_ACTIONS = ['prepare', 'confirm', 'status'];

export function createStudyBiliCommands({studio, bili}) {
  const requireBili = message => {
    if (!bili) throw Error(message);
    return bili;
  };

  const handlers = {
    'bili.feedback.list': args => studio.biliFeedback.list(args.roleId, args.before ?? null),
    'bili.feedback.view': args => studio.biliFeedback.view(args.roleId, args.taskId),
    'bili.feedback.frame': args => studio.biliFeedback.frame(args.roleId, args.taskId, args.frameId),
    'bili.status': args => requireBili('B 站可视化窗口需从桌面程序打开。').status(args.roleId),
    'draft.status': args =>
      studio.studyDrafts.status(args.roleId, args.room || 'desktop', {filter: args.filter, before: args.before}),
    'draft.grant': args => studio.studyDrafts.configure(args),
    'draft.review': args => studio.studyDrafts.review(args),
    'web.read': args => studio.webStudy.read(args),
    'web.list': args => studio.webStudy.list(args.roleId, args.room || 'desktop'),
    'web.topics': args =>
      studio.db.db
        .prepare(
          "SELECT c.room,s.name,s.state FROM conversations c JOIN scenes s ON s.id=c.scene_id WHERE c.role_id=? AND c.channel='desktop' AND s.kind='private' ORDER BY c.created,c.id"
        )
        .all(args.roleId),
    'web.view': args => studio.webStudy.view(args.roleId, args.room || 'desktop', args.readId),
    'web.summarize': args => studio.webStudy.summarize(args),
    'web.save': args => studio.webStudy.save(args),
    'web.withdraw': args => studio.webStudy.withdraw(args),
    'plan.status': args => studio.readingPlans.status(args.roleId, args.room || 'desktop'),
    'plan.save': args => studio.readingPlans.configure(args),
    'plan.pause': args => studio.readingPlans.pause(args),
  };

  for (const method of BILI_PUBLISH_ACTIONS) {
    handlers['bili.publish.' + method] = args => requireBili('请从桌面角色窗口核对这次互动。').publisher[method](args);
  }
  for (const method of BILI_VIEW_ACTIONS) {
    handlers['bili.' + method] = args => requireBili('B 站可视化窗口需从桌面程序打开。')[method](args);
  }

  return handlers;
}
