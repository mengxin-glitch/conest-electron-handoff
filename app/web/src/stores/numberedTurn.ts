import {invokeStudio, StudioClientError} from '@/api/studio';
import type {DesktopTurnSubmitArgs, PrivateScopeArgs, TurnState} from '../../../desktop/ipc/studio-api';

export type TurnInput = Pick<DesktopTurnSubmitArgs, 'text' | 'attachments' | 'memoryCandidate' | 'storyId'>;
export type PendingTurn = Omit<DesktopTurnSubmitArgs, keyof PrivateScopeArgs>;

const pendingStates = new Set(['queued', 'running', 'ready', 'sending']);

export function isTurnInProgress(state: string) {
  return pendingStates.has(state);
}

function receiptKeys({roleId, room, conversationId}: PrivateScopeArgs) {
  const scope = JSON.stringify([roleId, room, conversationId]);
  return {
    submission: 'conest.web.pendingTurn.v1:' + scope,
    attachment: 'conest.web.pendingTurnAttachment.v1:' + scope,
  };
}

export function pendingSubmission(scope: PrivateScopeArgs) {
  const {submission, attachment} = receiptKeys(scope);
  const submissionId = window.localStorage.getItem(submission);
  return submissionId ? {submissionId, hasAttachments: window.localStorage.getItem(attachment) === submissionId} : null;
}

export function rememberSubmission(scope: PrivateScopeArgs, submissionId: string, hasAttachments: boolean) {
  const {submission, attachment} = receiptKeys(scope);
  // Store the readiness hint first. It is only used when its ID matches the saved receipt.
  if (hasAttachments) window.localStorage.setItem(attachment, submissionId);
  else window.localStorage.removeItem(attachment);
  window.localStorage.setItem(submission, submissionId);
}

export function forgetSubmission(scope: PrivateScopeArgs, submissionId: string) {
  const {submission, attachment} = receiptKeys(scope);
  if (window.localStorage.getItem(submission) !== submissionId) return;
  window.localStorage.removeItem(submission);
  window.localStorage.removeItem(attachment);
}

export function sameTurnInput(previous: TurnInput, next: TurnInput) {
  const previousImages = previous.attachments ?? [];
  const nextImages = next.attachments ?? [];
  return (
    previous.text === next.text &&
    previous.memoryCandidate === next.memoryCandidate &&
    previous.storyId === next.storyId &&
    previousImages.length === nextImages.length &&
    previousImages.every((id, index) => id === nextImages[index])
  );
}

export function acceptedReplyNotice(state: string): string {
  switch (state) {
    case 'unknown':
      return '消息已保存，回复结果待核对。请检查模型服务或查看聊天记录。';
    case 'failed':
      return '消息已保存，本轮未完成回复。可在工作台核对模型和运行状态。';
    case 'cancelled':
      return '消息已保存，本轮已停止。';
    default:
      return '消息已保存，本轮暂无可用回复。';
  }
}

export function recoveredTurnNotice(state: string): string {
  if (state === 'completed') return '已核对，上一条消息已保存。可在聊天记录查看。';
  if (isTurnInProgress(state)) return '已核对，上一条消息已保存，本轮仍在处理。';
  return '已核对，' + acceptedReplyNotice(state);
}

export class UnconfirmedTurnError extends Error {
  constructor(cause?: unknown) {
    super('受理结果待核对，草稿已保留。再次发送会使用原编号。', {cause});
  }
}

function matchesSubmission(receipt: TurnState | null, submissionId: string): receipt is TurnState {
  return !!receipt?.turnId && receipt.submissionId === submissionId;
}

export async function checkNumberedTurn(scope: PrivateScopeArgs, submissionId: string): Promise<TurnState | null> {
  const receipt = await invokeStudio('turn.status', {...scope, submissionId}).catch(error => {
    throw new UnconfirmedTurnError(error);
  });
  if (receipt === null || matchesSubmission(receipt, submissionId)) return receipt;
  throw new UnconfirmedTurnError();
}

export async function acceptNumberedTurn(scope: PrivateScopeArgs, pending: PendingTurn): Promise<TurnState> {
  const {submissionId} = pending;
  let cause: unknown;
  try {
    const receipt = await invokeStudio('turn.submit', {...scope, ...pending});
    if (matchesSubmission(receipt, submissionId)) return receipt;
  } catch (error) {
    if (error instanceof StudioClientError && error.code !== 'INVALID_RESPONSE') throw error;
    cause = error;
  }

  // Acceptance may have committed before the receipt was lost or truncated.
  const receipt = await checkNumberedTurn(scope, submissionId);
  if (!receipt) throw new UnconfirmedTurnError(cause);
  return receipt;
}

function unreadableReply(cause?: unknown) {
  return new Error('消息已保存，暂时无法核对回复。请查看聊天记录。', {cause});
}

async function lookupAcceptedTurn<T extends {turnId: string}>(request: Promise<T | null>, turnId: string): Promise<T> {
  const result = await request.catch(cause => {
    throw unreadableReply(cause);
  });
  if (result?.turnId !== turnId) throw unreadableReply();
  return result;
}

export async function confirmNumberedReply(scope: PrivateScopeArgs, receipt: TurnState) {
  const {turnId, submissionId} = receipt;
  const deadline = Date.now() + 310_000;
  while (isTurnInProgress(receipt.state)) {
    if (Date.now() >= deadline) throw new Error('消息已保存，本轮仍在处理。请稍后查看聊天记录。');
    const status = await lookupAcceptedTurn(invokeStudio('turn.status', {...scope, turnId}), turnId);
    if (status.submissionId !== submissionId) throw unreadableReply();
    receipt = status;
    if (isTurnInProgress(receipt.state)) await new Promise(resolve => window.setTimeout(resolve, 240));
  }
  const {reply, state} = await lookupAcceptedTurn(invokeStudio('turn.read', {...scope, turnId}), turnId);
  if (!reply || state !== receipt.state) throw unreadableReply();
  forgetSubmission(scope, submissionId);
  if (reply.status === 'withheld') throw new Error('消息已保存，回复的来源或授权已变更，当前无法引用。');
  if (reply.status === 'available' || state === 'cancelled') return;
  throw new Error(acceptedReplyNotice(state));
}
