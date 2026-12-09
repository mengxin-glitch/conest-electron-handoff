import {ProactiveContact} from '../../proactive-contact.mjs';
import {activityContactFormat, contactInstruction, intervalContactFormat} from '../../contact-answer.mjs';

export const proactiveContactFeature = {
  id: 'proactive-contact',
  property: 'contacts',
  createService: ({studio}) => new ProactiveContact(studio),
  turnHooks(contacts) {
    return {
      onUserActivity(ctx) {
        contacts.userActivity(ctx.roleId);
      },
      beforeTurn(ctx) {
        if (ctx.inputRecord.action !== 'contact_proposal') return;
        const event = contacts.guard(ctx.task);
        ctx.contact = true;
        ctx.contactActivity = contacts.activityReceipt(event);
        ctx.responseFormat = ctx.contactActivity ? activityContactFormat : intervalContactFormat;
        if (ctx.contactActivity) ctx.requiredSources.push(event.activity.sourceId);
        ctx.skipUserMessage = true;
        ctx.skipLocalReply = true;
        ctx.completeTaskOnCommit = true;
        ctx.requireAbortWait = true;
        ctx.logKind = 'contact-proposal';
        ctx.logDetail = '已处理本次联系机会';
      },
      buildContext(ctx) {
        if (!ctx.contact || !ctx.messages.length) return;
        const instruction = contactInstruction(ctx.inputRecord.contactEvent.id, ctx.contactActivity);
        if (ctx.contactActivity) {
          ctx.messages.splice(
            0,
            ctx.messages.length,
            {role: 'system', content: `你是${ctx.context.roleName}。\n${ctx.context.persona}`},
            {role: 'user', content: instruction}
          );
        } else ctx.messages[ctx.messages.length - 1].content = instruction;
      },
      beforeSubmit(ctx) {
        if (ctx.contact) contacts.guard(ctx.task);
      },
      validateResponse(ctx) {
        if (ctx.contact) contacts.guard(ctx.task);
      },
      commitTurn(ctx) {
        if (ctx.contact) contacts.adopt(ctx.task, ctx.context.id, ctx.result.answer);
      },
    };
  },
  onScopeChange(contacts, scope) {
    contacts.fence(scope);
  },
  onShutdown(contacts) {
    contacts.stop();
  },
};
