import { useEffect, useState } from 'react';
import { api, key } from './api';
import { Modal } from './ConversationPanels';
import type { CapabilityRequest, Contact, OwnerCollaboration } from './types';

export function OwnerPermissionReview({ requestId, contacts, onClose, onChanged, onResolved }: {
  requestId: string; contacts: Contact[]; onClose: () => void; onChanged: () => Promise<unknown>; onResolved?: (message: string) => void;
}) {
  const [request, setRequest] = useState<CapabilityRequest | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const load = async () => setRequest(await api<CapabilityRequest>(`/capability-requests/${requestId}`));
  useEffect(() => { let live = true; void api<CapabilityRequest>(`/capability-requests/${requestId}`).then(value => live && setRequest(value)).catch(e => live && setError(e.message)); return () => { live = false; }; }, [requestId]);
  const name = (id: string) => id === 'self' ? '你' : contacts.find(item => item.id === id)?.name || id;
  const decide = async (choice: string) => {
    if (!request) return;
    setBusy(true);
    try {
      await api(`/capability-requests/${requestId}/${choice === 'revoke' ? 'revoke' : 'decision'}`, { ...(choice === 'revoke' ? {} : { choice }), version: request.version, clientId: key() });
      onResolved?.(choice === 'revoke' ? '已撤销共创权限' : choice === 'approve' ? '已同意共创权限' : '已拒绝共创权限');
      const refreshes = await Promise.allSettled([load(), onChanged()]);
      if (refreshes.some(result => result.status === 'rejected')) setError('决定已保存，暂时无法刷新权限详情。');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <Modal title="私有权限审核" onClose={onClose}><div className="artifact-records" data-testid="artifact-owner-permission"><p>此详情仅供作品所有者审核。</p>{error && <p className="im-error" role="alert">{error}</p>}{request && <><strong>{name(request.requestedBy)} · {request.capability} · {request.state}</strong><p>{request.reason}</p><dl><dt>作品与版本</dt><dd>{request.artifactId || '当前作品'} · {request.revisionId || '无'}</dd><dt>文件范围</dt><dd>{request.paths.join('、')}</dd><dt>执行者</dt><dd>{name(request.contactId)}</dd><dt>资料接收者</dt><dd data-testid="artifact-permission-audience">{request.audienceIds.map(name).join('、')}</dd></dl><p>{request.workId ? '仅用于这轮共创。成果会限制给本次获准的接收者；共享给整个群聊需要另行决定。' : '这次读取授权会把所选范围共享给列出的群聊接收者。'}</p>{request.state === 'pending' && <footer>{['approve', 'reject'].map(choice => <button key={choice} className={choice === 'approve' ? 'im-primary' : 'im-secondary'} disabled={busy} data-testid={`artifact-permission-${choice}`} onClick={() => void decide(choice)}>{choice === 'approve' ? '同意以上范围' : '不授权'}</button>)}</footer>}{request.state === 'approved' && request.workId && <button className="im-secondary" disabled={busy} data-testid="artifact-permission-revoke" onClick={() => void decide('revoke')}>撤回授权并停止本轮</button>}</>}</div></Modal>;
}

export function OwnerWorkReview({ workId, contacts, onClose, onChanged }: { workId: string; contacts: Contact[]; onClose: () => void; onChanged: () => Promise<unknown> }) {
  const [work, setWork] = useState<OwnerCollaboration | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [confirmed, setConfirmed] = useState(false);
  const load = async () => setWork(await api<OwnerCollaboration>(`/collaborations/${workId}`));
  useEffect(() => { let live = true; void api<OwnerCollaboration>(`/collaborations/${workId}`).then(value => live && setWork(value)).catch(e => live && setError(e.message)); return () => { live = false; }; }, [workId]);
  const name = (id: string) => contacts.find(item => item.id === id)?.name || id;
  const control = async (body: Record<string, unknown>) => { setBusy(true); try { await api(`/collaborations/${workId}/control`, { ...body, clientId: key() }); await load(); await onChanged(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  return <Modal title="私有执行详情" onClose={onClose}><div className="artifact-records" data-testid="artifact-owner-work"><p>此详情仅供所有者查看。执行记录和资料不作为群聊回复。</p>{error && <p className="im-error" role="alert">{error}</p>}{work && <><strong>{work.title} · {work.status}</strong>{work.error && <p className="im-error">{work.error}</p>}{work.steps.map(step => { const run = work.runs.find(run => run.id === step.runIds?.at(-1)); return <article key={step.id}><strong>{name(step.contactId)} · {step.status}</strong><p>{step.task}</p><p>{step.summary}</p>{(step.error || run?.error) && <p className="im-error">{step.error || run?.error}</p>}{run && <code>{run.id} · {run.status}</code>}{step.status === 'blocked' && !step.submittedRevisionId && <button className="im-secondary" disabled={busy} data-testid="collaboration-retry" onClick={() => void control({ action: 'retry', stepId: step.id })}>重试此步骤</button>}{step.status === 'unknown' && run && <><p>先在本机核查对应执行器已经停止，再查看作品版本与回执。放弃不会撤销已保存内容。</p><label className="artifact-checkbox"><input type="checkbox" data-testid="collaboration-stopped-confirm" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />已核查该执行器停止，并查看已保存贡献</label><button className="im-secondary" disabled={busy || !confirmed} data-testid="collaboration-abandon" onClick={() => void control({ action: 'reconcile', stepId: step.id, runId: run.id, confirmedStopped: confirmed, choice: 'abandon' })}>放弃这次未确认执行</button>{step.contributionId && step.submittedRevisionId && <button className="im-secondary" disabled={busy || !confirmed} data-testid="collaboration-adopt-saved" onClick={() => void control({ action: 'reconcile', stepId: step.id, runId: run.id, confirmedStopped: confirmed, choice: 'adopt_saved' })}>采用可核对的已整合贡献</button>}</>}</article>; })}{work.messages?.map((message, index) => <p key={index}>{message.fromContactId ? name(message.fromContactId) + '：' : ''}{message.text}</p>)}</>}</div></Modal>;
}
