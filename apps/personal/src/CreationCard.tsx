import { useState } from 'react';
import { ArrowUpRight, Check, FileText, ShieldCheck, Square } from 'lucide-react';
import { OwnerPermissionReview, OwnerWorkReview } from './ArtifactOwnerReview';
import { api, key } from './api';
import type { CreationProposal, CreationState, Contact } from './types';

export const creationLabel = (state: string) => ({ draft: '正在准备方案', ready: '等你决定', needs_input: '需要调整方案', approved: '方案已同意', rejected: '暂不制作', queued: '等待执行', running: '正在执行', verifying: '正在检查', completed: '本轮已完成', blocked: '需要处理', unknown: '执行结果待核查', cancelled: '已停止', waiting_dependency: '等待伙伴', waiting_local_changes: '版本已保存，本地修改待协调', waiting_permission: '等待权限决定', waiting_preview: '文件已保存，预览待检查' }[state] || state);

export function proposalLabel(proposal: CreationProposal) {
  const count = proposal.contributors.length;
  if (count > 1) return '共创方案';
  if (count === 1) return '执行方案';
  return '作品方案';
}

export function ProposalCard({ proposal, contacts, refresh, onError, onResolved }: { proposal: CreationProposal; contacts: Contact[]; refresh: () => Promise<unknown>; onError: (text: string) => void; onResolved?: (message: string) => void }) {
  const [busy, setBusy] = useState(false), [editing, setEditing] = useState(false), [goal, setGoal] = useState(proposal.goal);
  const [tasks, setTasks] = useState<Record<string, string>>({});
  const [paths, setPaths] = useState<Record<string, string>>({}), [dependencies, setDependencies] = useState<Record<string, string[]>>({});
  const name = (id: string) => proposal.participants.find(p => p.contactId === id)?.contactSnapshot.name || contacts.find(c => c.id === id)?.name || id;
  const soloExecutor = proposal.contributors.length === 1 ? proposal.contributors[0] : undefined;
  const act = async (choice: string) => {
    setBusy(true);
    try { await api(`/creation-proposals/${proposal.id}/decision`, { choice, version: proposal.version, clientId: key() }); }
    catch (error) { onError((error as Error).message); setBusy(false); await refresh().catch(() => {}); return; }
    onResolved?.(`${choice === 'approve' ? '已同意' : '已拒绝'}${proposalLabel(proposal)}`);
    try { await refresh(); }
    catch (error) { onError(`决定已保存，刷新失败。 ${(error as Error).message}`); }
    finally { setBusy(false); }
  };
  return <article className="creation-card creation-proposal" data-testid="creation-card" data-proposal-id={proposal.id}>
    <header>
      <FileText size={16} aria-hidden="true" />
      <div>
        <h3>{proposal.title}</h3>
        <small>{soloExecutor && `由 ${name(soloExecutor.contactId)} 执行 · `}{creationLabel(proposal.state)}</small>
      </div>
    </header>
    <p className="creation-goal creation-goal-preview">{proposal.goal}</p>
    {proposal.error && <p className="im-error">{proposal.error}</p>}
    <details data-testid="creation-scope">
      <summary data-testid="creation-show-details">查看完整方案</summary>
      <p className="creation-goal">{proposal.goal}</p>
      {proposal.contributors.length > 0 && <ol className="creation-roles">
        {proposal.contributors.map(item => <li key={item.contactId}>
          <strong>{name(item.contactId)}</strong>
          <span>{item.task}</span>
          {item.dependsOnContacts.length > 0 && <small>接着 {item.dependsOnContacts.map(name).join('、')} 的贡献继续</small>}
        </li>)}
      </ol>}
      <h4>授权范围和运行上限</h4>
      <dl>
        <dt>作品</dt><dd>{proposal.artifactId ? `修改 ${proposal.artifactId} · ${proposal.baseRevisionId}` : `新建一件${proposal.kind === 'website' ? '静态网页' : '文档'}`}</dd>
        <dt>可读取</dt><dd>这件作品的全部文件（**）；{proposal.sourceNames.join('、') || '本轮讨论内容'}</dd>
        <dt>可修改</dt><dd>{proposal.contributors.map(item => <div key={item.contactId}>{name(item.contactId)}：{item.writePaths.join('、')}</div>)}</dd>
        <dt>版本共享给</dt><dd>{proposal.audienceIds.map(id => id === 'self' ? '你' : name(id)).join('、')}；固定本轮产出版本</dd>
        <dt>执行上限</dt><dd>单个模型进程，30 分钟，24 个步骤，200 次工具调用</dd>
        <dt>执行配置</dt><dd>{proposal.participants.filter(p => proposal.contributors.some(c => c.contactId === p.contactId)).map(p => <div key={p.contactId}>{p.contactSnapshot.name} · {p.localAgentId} · {p.executionSnapshot?.model || '默认模型'} · {p.executionSnapshot?.thinking || '默认思考'}</div>)}</dd>
      </dl>
    </details>
    {editing && <form className="creation-edit" data-testid="creation-edit" onSubmit={async event => { event.preventDefault(); setBusy(true); try { await api(`/creation-proposals/${proposal.id}/change`, { version: proposal.version, goal, tasks, paths: Object.fromEntries(Object.entries(paths).map(([id, value]) => [id, value.split(',').map(p => p.trim()).filter(Boolean)])), dependencies, clientId: key() }); setEditing(false); await refresh(); } catch (error) { onError((error as Error).message); } finally { setBusy(false); } }}><label>作品目标<textarea value={goal} onChange={e => setGoal(e.target.value)} maxLength={4000} data-testid="creation-edit-goal" /></label>{proposal.contributors.map(item => <label key={item.contactId}>{name(item.contactId)} 的分工<textarea value={tasks[item.contactId] ?? item.task} onChange={e => setTasks({ ...tasks, [item.contactId]: e.target.value })} maxLength={3000} /><span>修改范围<input value={paths[item.contactId] ?? item.writePaths.join(',')} onChange={e => setPaths({ ...paths, [item.contactId]: e.target.value })} /></span><span>依赖（可多选，清空表示独立执行）<select multiple data-testid={`creation-dependencies-${item.contactId}`} value={dependencies[item.contactId] ?? item.dependsOnContacts} onChange={e => setDependencies({ ...dependencies, [item.contactId]: Array.from(e.target.selectedOptions, option => option.value) })}>{proposal.contributors.filter(other => other.contactId !== item.contactId).map(other => <option key={other.contactId} value={other.contactId}>{name(other.contactId)}</option>)}</select></span></label>)}<button className="im-primary" disabled={busy} data-testid="creation-save">保存修改，重新审核</button></form>}
    {['ready', 'needs_input'].includes(proposal.state) && <footer><button className="im-primary" disabled={busy || proposal.state !== 'ready' || editing} data-testid="creation-approve" onClick={() => void act('approve')}><Check size={16} />同意，开始制作</button><button className="im-secondary" disabled={busy} data-testid="creation-adjust" onClick={() => setEditing(!editing)}>调整方案</button><button className="im-text-button" disabled={busy} data-testid="creation-reject" onClick={() => void act('reject')}>暂不做</button></footer>}
  </article>;
}
export function CreationCards({ state, group, contacts, refresh, onOpen, onError }: { state?: CreationState; group: boolean; contacts: Contact[]; refresh: () => Promise<unknown>; onOpen: (id: string, revisionId?: string) => void; onError: (text: string) => void }) {
  const [busy, setBusy] = useState(''), [permissionId, setPermissionId] = useState<string | null>(null), [workId, setWorkId] = useState<string | null>(null);
  if (!state) return null;
  const act = async (path: string, body: Record<string, unknown>) => { setBusy(path); try { await api(path, { ...body, clientId: key() }); await refresh(); } catch (error) { onError((error as Error).message); } finally { setBusy(''); } };
  const name = (id: string) => contacts.find(c => c.id === id)?.name || id;
  return <div className={group ? 'creation-cards in-group' : 'creation-cards'} data-testid="creation-cards">
    {state.proposals.map(proposal => <ProposalCard key={`${proposal.id}-${proposal.version}`} proposal={proposal} contacts={contacts} refresh={refresh} onError={onError} />)}
    {state.permissionRequests.map(request => <article className="creation-card permission-card" key={request.id} data-testid="artifact-permission-card"><header><ShieldCheck size={22} /><div><small>额外权限 · {request.state === 'pending' ? '等你决定' : request.state}</small><h3>{name(request.requestedBy)} 提交了权限申请</h3></div></header><p>所有者可私下审核用途、文件范围和资料接收者。</p><button className="im-secondary" data-testid="artifact-permission-review" onClick={() => setPermissionId(request.id)}>查看并审核权限</button></article>)}
    {state.collaborations.map(work => <article className="creation-card creation-result" key={work.id} data-testid="artifact-result-card" data-notification-work-id={work.id}><header><FileText size={22} /><div><small>{creationLabel(work.status)}</small><h3>{work.title}</h3></div></header>{work.error && <p className="im-field-hint" data-testid="collaboration-blocker">{work.error}</p>}<ol className="creation-roles">{work.steps.map(step => <li key={step.id}><strong>{name(step.contactId)} · {creationLabel(step.status)}</strong></li>)}</ol>{work.finalChecks && <p className="im-field-hint">文件与资源检查：{work.finalChecks.passed ? '已通过' : '需要处理'}{work.previewChecks ? ` · 预览检查：${work.previewChecks.passed ? '已通过' : '需要处理'}` : ''}</p>}<footer>{work.artifactId && work.finalRevisionId && <button className="im-primary" data-testid="artifact-open" onClick={() => onOpen(work.artifactId!, work.finalRevisionId)}>打开本轮版本<ArrowUpRight size={16} /></button>}<button className="im-text-button" data-testid="collaboration-owner-review" onClick={() => setWorkId(work.id)}>查看私有执行详情</button>{!['completed', 'cancelled'].includes(work.status) && <button className="im-secondary" disabled={Boolean(busy)} data-testid="collaboration-stop" onClick={() => void act(`/collaborations/${work.id}/control`, { action: 'stop' })}><Square size={13} />停止本轮</button>}</footer></article>)}
    {state.links.filter(link => !state.collaborations.some(work => work.artifactId === link.artifactId)).map(link => <button className="creation-linked" key={link.id} data-testid="artifact-linked" onClick={() => onOpen(link.artifactId, link.revisionId)}><FileText size={18} /><span>已共享作品 · {link.revisionId}<small>{link.follow ? '跟随新版本' : '固定版本'} · {link.paths.join('、')}</small></span><ArrowUpRight size={16} /></button>)}
    {state.toolActivity.length > 0 && <details className="creation-activity" data-testid="artifact-tool-activity"><summary>{state.toolActivity.length} 次实际工具调用</summary>{state.toolActivity.map(item => <p key={item.id}><span>{name(item.contactId)}</span><code>{item.name}</code><small>{item.state === 'pending' ? '待核查' : item.ok ? '已完成' : '未完成'}</small></p>)}</details>}
    {permissionId && <OwnerPermissionReview requestId={permissionId} contacts={contacts} onClose={() => setPermissionId(null)} onChanged={refresh} />}
    {workId && <OwnerWorkReview workId={workId} contacts={contacts} onClose={() => setWorkId(null)} onChanged={refresh} />}
  </div>;
}
