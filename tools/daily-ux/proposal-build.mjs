// 构建期补丁：把「她自己提议记忆」与「按风险自动采纳」接进 lampLight.5。
// 与其它补丁模块同规矩：锚点必须唯一。

function patch(source, plan) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  for (const [beforeText, afterText] of plan) {
    const before = beforeText.replace(/\n/g, eol);
    const index = source.indexOf(before);
    if (index < 0 || source.indexOf(before, index + 1) >= 0) {
      throw new Error('记忆提议补丁锚点缺失或重复：' + beforeText.slice(0, 120));
    }
    source = source.slice(0, index) + afterText.replace(/\n/g, eol) + source.slice(index + before.length);
  }
  return source;
}

/** desktop/commands.mjs：命令层决定这一轮要不要给她提议机会，并暴露设置读写。 */
export function proposalCommands(source) {
  return patch(source, [
    [
      "import {createContinuityService} from './continuity-service.mjs';",
      `import {createContinuityService} from './continuity-service.mjs';
import {normalizeProposalSettings,shouldOffer,noteTurn,PROPOSAL_KEY} from '../core/memory-proposal.mjs';`,
    ],
    [
      "        result=await studio.chat({roleId:args.roleId,room,content:args.content,images,memoryCandidate:args.memoryCandidate,acceptDraft});for(const id of ids)attachments.delete(id);break;}",
      `        const offered=shouldOffer(studio.db,args.roleId,{explicit:args.memoryCandidate});
        result=await studio.chat({roleId:args.roleId,room,content:args.content,images,memoryCandidate:offered,acceptDraft});
        if(offered)noteTurn(studio.db,args.roleId,{offered:true});
        for(const id of ids)attachments.delete(id);break;}`,
    ],
    [
      "      case'conversation.create':",
      `      case'memory.proposal.get':result=normalizeProposalSettings(studio.db.setting(PROPOSAL_KEY(args.roleId),null),{allowEmpty:true});break;
      case'memory.proposal.save':result=(()=>{const next=normalizeProposalSettings(args.settings);studio.db.setSetting(PROPOSAL_KEY(args.roleId),next);studio.update();return next;})();break;
      case'conversation.create':`,
    ],
  ]);
}

/** core/memory-candidates.mjs：候选落库后，按风险决定是否直接采纳。 */
export function proposalCandidates(source) {
  return patch(source, [
    [
      "import {readProvidedOwnerMemoryDecisions,recordOwnerMemoryDecision} from './owner-memory-decisions.mjs';",
      `import {readProvidedOwnerMemoryDecisions,recordOwnerMemoryDecision} from './owner-memory-decisions.mjs';
import {autoAcceptAllowed} from './memory-proposal.mjs';`,
    ],
    [
      "      if (verified&&r.format===1) recordOwnerMemoryDecision(this.store, scope, r.profile, r);",
      `      if (verified&&r.format===1) recordOwnerMemoryDecision(this.store, scope, r.profile, r);
      try{ if(!r.autoReviewed&&autoAcceptAllowed(this.store, r.roleId, {format:r.format, temperature:r.generationTemperature})) this.autoReview(r.id, scope); }catch{}`,
    ],
    [
      '  review(args) {',
      `  autoReview(id, scope) {
    return transaction(this.db, () => {
      const r = candidateRecord(this.db, id);
      if (r.status !== 'pending' || r.autoReviewed) return null;
      this.verify(r);
      r.status = 'accepted';
      r.version++;
      r.autoReviewed = true;
      r.approval = {actor:'system:risk-policy', decision:'accepted', at:this.runtime.now(), reviewHash:r.reviewHash, policy:'low-risk-own-choice'};
      this.save(r);
      r.memoryId = this.store.memory.saveRoleProposal(id);
      this.save(r);
      this.store.memory._memory(r.memoryId, scope, new Map());
      return {status:'accepted', memoryId:r.memoryId, automatic:true};
    });
  }
  review(args) {`,
    ],
  ]);
}

/** core/memory-store.mjs：让 saveRoleProposal 接受策略自动采纳，但仍记录区别。 */
export function proposalStore(source) {
  return patch(source, [
    [
      "if(r.status!=='accepted'||r.memoryId||r.approval?.actor!=='human:local-owner'||r.approval?.decision!=='accepted'||r.approval?.reviewHash!==r.reviewHash)throw invalid();",
      "if(r.status!=='accepted'||r.memoryId||!ACCEPTING_ACTORS.includes(r.approval?.actor)||r.approval?.decision!=='accepted'||r.approval?.reviewHash!==r.reviewHash)throw invalid();",
    ],
    [
      "creationMethod:'role_proposal_owner_accepted',proposedBy:r.proposedBy,acceptedBy:'human:local-owner'",
      "creationMethod:r.approval.actor==='system:risk-policy'?'role_proposal_auto_accepted':'role_proposal_owner_accepted',proposedBy:r.proposedBy,acceptedBy:r.approval.actor",
    ],
    [
      "import {randomUUID} from 'node:crypto';",
      "import {randomUUID} from 'node:crypto';\nimport {ACCEPTING_ACTORS} from './memory-candidate-evidence.mjs';",
    ],
  ]);
}

/** core/memory-candidate-evidence.mjs：证据链同样要接受策略采纳，否则回读会失败。 */
export function proposalEvidence(source) {
  return patch(source, [
    [
      "export function acceptedCandidate(db,id,memoryId){const result=completedCandidate(db,id),r=result.record;if(r.status!=='accepted'||r.memoryId!==memoryId||r.approval?.actor!=='human:local-owner'||r.approval?.decision!=='accepted'||r.approval?.reviewHash!==r.reviewHash||!Number.isSafeInteger(r.approval?.at))throw invalid();return result;}",
      "export const ACCEPTING_ACTORS=Object.freeze(['human:local-owner','system:risk-policy']);\nexport function acceptedCandidate(db,id,memoryId){const result=completedCandidate(db,id),r=result.record;if(r.status!=='accepted'||r.memoryId!==memoryId||!ACCEPTING_ACTORS.includes(r.approval?.actor)||r.approval?.decision!=='accepted'||r.approval?.reviewHash!==r.reviewHash||!Number.isSafeInteger(r.approval?.at))throw invalid();return result;}",
    ],
    [
      "  if(r.format===2)return {format:2,id:r.id,proposedBy:r.proposedBy,acceptedBy:'human:local-owner',acceptedAt:r.approval.at,",
      "  if(r.format===2)return {format:2,id:r.id,proposedBy:r.proposedBy,acceptedBy:r.approval.actor,acceptedAt:r.approval.at,",
    ],
    [
      "  return {id:r.id,proposedBy:r.proposedBy,acceptedBy:'human:local-owner',acceptedAt:r.approval.at,sourceMessageId:r.input.messageId",
      "  return {id:r.id,proposedBy:r.proposedBy,acceptedBy:r.approval.actor,acceptedAt:r.approval.at,sourceMessageId:r.input.messageId",
    ],
  ]);
}

/** ui/app.js：未勾选时不传明确否定，把决定权交回后端；勾选仍优先；设置页加开关。 */
export function proposalUI(source) {
  const already = "...(memoryCandidate?{memoryCandidate:true}:{})";
  const legacy = "await call('chat.send',{...scopeArgs,content:value,attachments:images.map(image=>image.id),memoryCandidate,";
  if (!source.includes(already)) {
    const index = source.indexOf(legacy);
    if (index < 0 || source.indexOf(legacy, index + 1) >= 0) {
      throw new Error('记忆提议补丁锚点缺失或重复：' + legacy.slice(0, 120));
    }
    source = source.slice(0, index) +
      "await call('chat.send',{...scopeArgs,content:value,attachments:images.map(image=>image.id),...(memoryCandidate?{memoryCandidate:true}:{})," +
      source.slice(index + legacy.length);
  }
  const anchor = "grid.append(form,guide);content.append(grid);";
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + 1) >= 0) {
    throw new Error('记忆提议补丁锚点缺失或重复：' + anchor);
  }
  if (source.includes('proposalCard')) {
    throw new Error('记忆提议设置块已存在，拒绝重复插入。');
  }
  source = source.slice(0, index) +
    `const proposalCard=el('article','card');
  proposalCard.append(el('h3','','她要自己记什么'),el('p','muted','默认由你在发送前勾选才会提议。开启后，她会每隔几轮主动提一次，你仍然可以只点采纳或拒绝。'));
  const proposal=await call('memory.proposal.get',{roleId:r.id}).catch(()=>null);
  if(proposal){
    const mode=selector(proposalCard,'提议方式',[{value:'manual',label:'只在我勾选时提议'},{value:'auto',label:'让她自己定期提议'}],proposal.mode);
    const every=field(proposalCard,'每隔几轮提议一次（2–100）',proposal.everyN,'number');
    const accept=el('input');accept.type='checkbox';accept.checked=proposal.autoAccept===true;
    const acceptLabel=el('label','check');acceptLabel.append(accept,document.createTextNode('她自己的选择可以直接保留，不必每条都问我'));
    proposalCard.append(acceptLabel,el('p','muted','自动保留只对她公开说出的选择生效，而且只在该轮用「稳」时才生效。涉及你的话一律等你确认。'));
    proposalCard.append(button('保存记忆提议设置',()=>safe(async()=>{const next=await call('memory.proposal.save',{roleId:r.id,settings:{mode:mode.value,everyN:Number(every.value),autoAccept:accept.checked}});if(context.current())notify(next.mode==='auto'?'她会自己定期提议了':'已改为只在你勾选时提议');},context.current),'primary'));
  }
  guide.append(log,proposalCard);` +
    source.slice(index);
  return source;
}
