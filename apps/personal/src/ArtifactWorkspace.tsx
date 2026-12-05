import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Bot, CornerUpLeft, Download, FolderOpen, Share2 } from 'lucide-react';
import { api, key } from './api';
import { desktopBridge } from './native';
import { RichText } from './Markdown';
import { OwnerPermissionReview } from './ArtifactOwnerReview';
import { ArtifactAgentHandoff } from './ArtifactAgentHandoff';
import type { ArtifactHandoffDraft } from './conversation-state';
import { creationLabel } from './CreationCard';
import type { ArtifactDetail, Contact, ThreadSummary, WorkspaceArtifact } from './types';

type File = { path: string; text: string; sha256: string };
export function ArtifactWorkspace({ artifactId, initialRevisionId, contacts, threads, toolbar, onBack, onOpenThread, onOpenSource, onDiscuss, onChanged }: { artifactId: string; initialRevisionId?: string; contacts: Contact[]; threads: ThreadSummary[]; toolbar: ReactNode; onBack: () => void; onOpenThread: (id: string) => void; onOpenSource: (source: NonNullable<WorkspaceArtifact['origin']>) => void; onDiscuss: (threadId: string, text: string, handoff: ArtifactHandoffDraft, prepareOnly?: boolean) => Promise<void>; onChanged: () => Promise<unknown> }) {
  const [detail, setDetail] = useState<ArtifactDetail | null>(null), [selectedRevisionId, setRevision] = useState(initialRevisionId || '');
  const [tab, setTab] = useState('preview');
  const [readFile, setReadFile] = useState<{ revisionId: string; file: File } | null>(null);
  const [selection, setSelection] = useState<{ revisionId: string; path: string } | null>(null);
  const [preview, setPreview] = useState<{ id: string } | null>(null), [editing, setEditing] = useState(false), [text, setText] = useState('');
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [sharing, setSharing] = useState(false);
  const [permissionId, setPermissionId] = useState<string | null>(null);
  const [agentHandoff, setAgentHandoff] = useState(false);
  const [threadId, setShareThread] = useState(''), [follow, setFollow] = useState(false), [sharePaths, setSharePaths] = useState('**');
  const desktop = desktopBridge();
  const load = useCallback(async () => { setDetail(await api<ArtifactDetail>(`/library/artifacts/${artifactId}`)); }, [artifactId]);
  useEffect(() => { let live = true; void load().catch(e => live && setError(e.message)); const unsubscribe = desktop?.onChanged(() => { if (live) void load().catch(e => setError(e.message)); }); return () => { live = false; unsubscribe?.(); }; }, [load, desktop]);
  const artifact = detail?.artifact;
  const revisionId = selectedRevisionId || artifact?.deliveredRevisionId || artifact?.headRevisionId || '';
  const revision = detail?.revisions.find(r => r.id === revisionId);
  const origin = artifact?.origin;
  const paths = Object.keys(revision?.files || {});
  const document = revision?.documentPresentation;
  const selectedPath = selection?.revisionId === revisionId && paths.includes(selection.path) ? selection.path : '';
  const deliveryPending = !selectedRevisionId && !artifact?.deliveredRevisionId;
  const previewPath = document?.paths.includes(selectedPath) ? selectedPath : deliveryPending ? '' : document?.entryPath || '';
  const path = tab === 'files' ? selectedPath || document?.entryPath || paths[0] || '' : tab === 'preview' ? previewPath : '';
  const file = readFile?.revisionId === revisionId && readFile.file.path === path ? readFile.file : null;
  const invalidRevision = Boolean(detail && revisionId && !revision);
  const selectFile = (path: string) => { setSelection({ revisionId, path }); setEditing(false); };
  useEffect(() => {
    if (!revision || !path) return;
    let live = true; setEditing(false);
    void api<{ files: File[] }>(`/library/artifacts/${artifactId}/files`, { revisionId, path }).then(value => { if (live) {
      const file = value.files[0];
      setReadFile(file ? { revisionId, file } : null);
      setText(file?.text || '');
    } }).catch(e => live && setError(e.message));
    return () => { live = false; };
  }, [artifactId, revisionId, path]);
  useEffect(() => {
    setPreview(null); if (!revision || artifact?.kind !== 'website' || tab !== 'preview') return;
    let live = true; void api<{ id: string }>(`/library/artifacts/${artifactId}/preview`, { revisionId }).then(value => live && setPreview(value)).catch(e => live && setError(e.message)); return () => { live = false; };
  }, [artifactId, revisionId, artifact?.kind, tab]);
  const mutate = async (body: Record<string, unknown>) => {
    if (!artifact) return; setBusy(true); setError('');
    try { const next = await api<{ headRevisionId: string }>(`/library/artifacts/${artifactId}/change`, { ...body, expectedVersion: artifact.version, clientId: key() }); await load(); if (next.headRevisionId) setRevision(next.headRevisionId); setEditing(false); await onChanged(); }
    catch (error) { setError((error as Error).message); } finally { setBusy(false); }
  };
  const native = async (kind: 'reveal' | 'export') => { setError(''); try { const result = await desktop?.artifactAction?.({ kind, artifactId, revisionId }); if (result?.path) setNotice(`已导出到 ${result.path}`); } catch (error) { setError((error as Error).message); } };
  const name = (id: string) => id === 'self' ? '你' : contacts.find(c => c.id === id)?.name || id;
  return <section className="artifact-workspace" data-testid="artifact-workspace">
    <header className="im-header"><button className="im-icon" aria-label="返回作品列表" onClick={onBack}><ArrowLeft size={20} /></button>{toolbar}<div className="im-header-copy"><strong title={artifact?.title}>{artifact?.title || '正在打开作品…'}</strong><small>{artifact?.kind === 'website' ? '静态网页' : '文档'} · {artifact?.status === 'archived' ? '已归档' : artifact?.acceptedRevisionId === revisionId ? '你已接受此版本' : '版本已保存'}</small></div><button className="im-icon" aria-label="共享作品" data-testid="artifact-share" onClick={() => setSharing(!sharing)}><Share2 size={19} /></button></header>
    <div className="artifact-toolbar"><label>查看版本<select aria-label="查看版本" data-testid="artifact-revision-select" value={revisionId} onChange={e => setRevision(e.target.value)}>{detail?.revisions.map((item, index) => <option value={item.id} key={item.id}>版本 {index + 1}{item.id === artifact?.deliveredRevisionId ? ' · 最新交付' : item.id === artifact?.headRevisionId ? ' · 工作版本' : ''} · {item.id.slice(-8)}</option>)}</select></label><button className="im-text-button" disabled={!desktop?.artifactAction} data-testid="artifact-reveal" onClick={() => void native('reveal')}><FolderOpen size={15} />Finder</button><button className="im-text-button" disabled={!revisionId || !desktop?.artifactAction} data-testid="artifact-export" onClick={() => void native('export')}><Download size={15} />导出</button></div>
    {(origin || revision) && <div className="library-preview-toolbar">
      {origin && <button type="button" className="im-secondary" data-testid="artifact-origin" onClick={() => onOpenSource(origin)}>
        <CornerUpLeft size={16} /> <span dir="auto">{origin.threadTitle} · 原消息</span>
      </button>}
      {revision && artifact?.status !== 'archived' && <button type="button" className="im-secondary" data-testid="artifact-agent-handoff" onClick={() => setAgentHandoff(true)}>
        <Bot size={16} /> 请 Agent 修改
      </button>}
    </div>}
    {invalidRevision && <p className="artifact-notice im-error" role="alert">指定版本不存在，未切换到其他版本。</p>}{error && <p className="artifact-notice im-error" role="alert">{error}</p>}{notice && <p className="artifact-notice" role="status" data-testid="artifact-share-notice">{notice}</p>}
    {sharing && <form className="artifact-share-form" data-testid="artifact-share-form" onSubmit={async event => { event.preventDefault(); setBusy(true); try { await api(`/library/artifacts/${artifactId}/share`, { threadId, revisionId, follow, paths: sharePaths.split(',').map(p => p.trim()).filter(Boolean), clientId: key() }); setNotice(`已共享到 ${threads.find(t => t.id === threadId)?.title || '所选群聊'}，${follow ? '跟随新版本' : '固定当前所选版本'}`); setSharing(false); await load(); await onChanged(); } catch (error) { setError((error as Error).message); } finally { setBusy(false); } }}><strong>把这个版本带到另一个群聊</strong><label>群聊<select required value={threadId} data-testid="artifact-share-thread" onChange={e => setShareThread(e.target.value)}><option value="">请选择群聊</option>{threads.filter(t => t.kind === 'group').map(thread => <option value={thread.id} key={thread.id}>{thread.title}</option>)}</select></label><label>文件范围<input value={sharePaths} onChange={e => setSharePaths(e.target.value)} data-testid="artifact-share-paths" /><small>** 表示全部文件；多个路径用英文逗号分隔。</small></label><label className="artifact-checkbox"><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)} data-testid="artifact-share-follow" />允许这个群聊跟随未来版本</label><p>接收者：{threads.find(t => t.id === threadId)?.memberIds?.map(name).join('、') || '选择群聊后显示'}<br />共享版本：{revisionId}</p><button className="im-primary" disabled={busy || !threadId || !revision} data-testid="artifact-share-confirm">同意共享这个范围</button></form>}
    {artifact && ['blocked_by_local_changes', 'unknown'].includes(artifact.materializationState) && <div className="artifact-local-warning" data-testid="artifact-local-warning"><strong>版本已保存，Finder 文件需要协调</strong><p>本地内容已保留。预览指向所选不可变版本。</p><button className="im-secondary" disabled={busy} onClick={() => void mutate({ action: 'import-local' })}>导入人的本地修改</button><button className="im-text-button" disabled={busy} onClick={async () => { setBusy(true); try { await api(`/library/artifacts/${artifactId}/resolve-local`, { action: 'preserve-and-update', clientId: key() }); await load(); } catch (error) { setError((error as Error).message); } finally { setBusy(false); } }}>保留副本后采用新版本</button></div>}
    <nav className="artifact-tabs" aria-label="作品视图">{[['preview', '预览'], ['files', '文件'], ['history', '版本'], ['activity', '活动'], ['permissions', '权限']].map(([id, label]) => <button key={id} aria-current={tab === id ? 'page' : undefined} data-testid={`artifact-tab-${id}`} onClick={() => setTab(id!)}>{label}</button>)}</nav>
    <div className={`artifact-content artifact-${tab}`}>
      {tab === 'preview' && !invalidRevision && <>
        {!artifact ? <p className="artifact-notice" role="status">正在打开作品…</p>
          : artifact.kind === 'website' ? preview ? <iframe key={preview.id} title={`${artifact.title}的隔离预览`} data-testid="artifact-preview" src={`agentroom-artifact://${preview.id}/index.html`} sandbox="allow-scripts" referrerPolicy="no-referrer" /> : <p className="artifact-notice" role="status">正在核验并打开这个版本…</p>
          : previewPath ? file ? <div className="artifact-document" data-testid="artifact-document-preview"><RichText text={file.text} reading /></div>
            : !error && <p className="artifact-notice" role="status">正在读取正文…</p>
          : !deliveryPending && document?.paths.length ? <div className="artifact-document-options">
            <p>这个版本有多份文档。选择要阅读的文件。</p>
            <ul aria-label="可预览的文件">{document.paths.map(item => <li key={item}><button className="im-secondary" onClick={() => selectFile(item)} data-testid="artifact-preview-choice">{item}</button></li>)}</ul>
          </div>
          : <div className="artifact-document-options" data-testid="artifact-document-pending">
            <p>正文尚未交付</p>
            {paths.length > 0 && <button className="im-text-button" onClick={() => setTab('files')} data-testid="artifact-open-files">查看现有文件</button>}
          </div>}
      </>}
      {tab === 'files' && <div className="artifact-file-layout"><nav aria-label="作品文件">{paths.map(item => <button data-testid="artifact-file" aria-current={path === item ? 'page' : undefined} key={item} onClick={() => selectFile(item)}>{item}{item === document?.entryPath && <small className="artifact-entry-marker">正文</small>}</button>)}</nav><section>
        <header><strong>{path}</strong>
          {document?.paths.includes(path) && document.entryPath !== path && revisionId === artifact?.headRevisionId && <button className="im-text-button" disabled={busy} data-testid="artifact-set-entry" onClick={() => void mutate({ action: 'set-entry', path })}>设为正文</button>}
          <button className="im-text-button" disabled={!file || revisionId !== artifact?.headRevisionId} data-testid="artifact-edit" onClick={() => setEditing(!editing)}>{editing ? '取消编辑' : '编辑文件'}</button>
        </header>
        {editing && file ? <form onSubmit={e => { e.preventDefault(); void mutate({ action: 'edit', path, text, expectedHash: file.sha256 }); }}><textarea aria-label="文件内容" data-testid="artifact-editor" value={text} onChange={e => setText(e.target.value)} /><button className="im-primary" disabled={busy} data-testid="artifact-edit-save">保存为人的贡献</button></form> : <pre data-testid="artifact-file-content">{file?.text}</pre>}
      </section></div>}
      {tab === 'history' && <div className="artifact-records">{detail?.revisions.map((item, index) => <article key={item.id} data-testid="artifact-revision"><strong>版本 {index + 1} · {item.id.slice(-8)}</strong><p>{new Date(item.createdAt).toLocaleString('zh-CN')} · {Object.keys(item.files).length} 个文件</p><p>{detail.contributions.filter(c => c.revisionId === item.id).map(c => `${name(c.contactId)}：${c.summary || '文件贡献'}`).join('；')}</p><button className="im-text-button" onClick={() => { setRevision(item.id); setTab('preview'); }}>查看此版本</button><button className="im-text-button" disabled={busy} data-testid="artifact-accept" onClick={() => void mutate({ action: 'accept', revisionId: item.id })}>{artifact?.acceptedRevisionId === item.id ? '已接受' : '接受此版本'}</button>{item.id !== artifact?.headRevisionId && <button className="im-text-button" disabled={busy} data-testid="artifact-restore" onClick={() => void mutate({ action: 'restore', revisionId: item.id })}>恢复为新版本</button>}</article>)}</div>}
      {tab === 'activity' && <div className="artifact-records">{detail?.collaborations.map(work => <article key={work.id}><strong>{creationLabel(work.status)}</strong><button className="im-text-button" onClick={() => onOpenThread(work.threadId)}>回到讨论</button>{work.steps.map(step => <p key={step.id}>{name(step.contactId)} · {creationLabel(step.status)} · {step.task}</p>)}</article>)}{detail?.contributions.map(item => <article key={item.id}><strong>{name(item.contactId)} · {item.state === 'integrated' ? '已整合' : item.state}</strong><p>{item.summary || '文件贡献'}</p><code>{item.runId}</code></article>)}</div>}
      {tab === 'permissions' && <div className="artifact-records"><p>这件作品由你拥有。每轮的修改范围由对应方案单独授权。</p>{detail?.links.map(link => <article key={link.id}><strong>{threads.find(t => t.id === link.threadId)?.title || link.threadId}</strong><p>{link.state === 'revoked' ? '已撤回 · ' : ''}{link.follow ? '跟随未来版本' : `固定版本 ${link.revisionId}`} · {link.paths.join('、')}</p><p>接收者：{link.audienceIds.map(name).join('、')}</p><button className="im-text-button" onClick={() => onOpenThread(link.threadId)}>继续讨论</button>{link.state === 'active' && <button className="im-text-button" data-testid="artifact-share-revoke" disabled={busy} onClick={async () => { setBusy(true); try { await api(`/library/artifacts/${artifactId}/share`, { threadId: link.threadId, revoke: true, expectedVersion: link.version || 1, clientId: key() }); await load(); await onChanged(); } catch (error) { setError((error as Error).message); } finally { setBusy(false); } }}>撤回本群共享</button>}</article>)}{detail?.permissions.map(request => <article key={request.id}><strong>额外权限 · {request.state}</strong><button className="im-text-button" data-testid="artifact-private-permission" onClick={() => setPermissionId(request.id)}>查看私有授权详情</button></article>)}{detail?.ownerOperations.filter(item => ['pending', 'unknown'].includes(item.state)).map(operation => <article key={operation.id} data-testid="artifact-owner-operation"><strong>文件操作回执待核查 · {operation.action}</strong><p>请先核查已保存版本和工作副本。放弃回执不会撤销文件修改。</p><button className="im-secondary" disabled={busy} data-testid="artifact-owner-abandon" onClick={() => void mutate({ action: 'reconcile-owner', operationId: operation.id, confirmedReviewed: true })}>已核查，放弃未确认回执</button></article>)}<button className="im-secondary" disabled={busy} data-testid="artifact-archive" onClick={() => void mutate({ action: artifact?.status === 'archived' ? 'unarchive' : 'archive' })}>{artifact?.status === 'archived' ? '取消归档' : '归档作品'}</button></div>}
    </div>
    {agentHandoff && artifact && revision && detail && <ArtifactAgentHandoff artifactId={artifact.id} title={artifact.title} revisionId={revision.id}
      versionNumber={detail.revisions.indexOf(revision) + 1} contacts={contacts} threads={threads}
      onClose={() => setAgentHandoff(false)} onDiscuss={onDiscuss} />}
    {permissionId && <OwnerPermissionReview requestId={permissionId} contacts={contacts} onClose={() => setPermissionId(null)} onChanged={async () => { await load(); await onChanged(); }} />}
  </section>;
}
