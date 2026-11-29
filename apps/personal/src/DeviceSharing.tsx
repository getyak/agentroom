import { useEffect, useRef, useState } from "react";
import { Copy, Monitor, Share2 } from "lucide-react";
import { desktopBridge } from "./native";
import { api } from "./api";

type Grant = { id: string; recipientAddress: string; contactIds: string[] };
type Invitation = { url: string; token: string; grantId: string };
type Sharing = {
  enabled: boolean; trustedPeerAddresses: string[]; name: string; host: string; addresses: string[]; state: string; error: string;
  contacts: { id: string; name: string; selected: boolean; canShare: boolean }[];
  grants: Grant[];
  requests: { id: string; contactName: string; threadId: string; state: string }[];
};
export function DeviceSharing({ onRefresh }: { onRefresh: () => Promise<void> }) {
  const [data, setData] = useState<Sharing | null>(null), [name, setName] = useState(""), [host, setHost] = useState("");
  const [recipient, setRecipient] = useState(""), [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [invite, setInvite] = useState<Invitation | null>(null), [notice, setNotice] = useState("");
  const initialized = useRef(false), pending = useRef(false);
  const reload = async () => {
    const value = await api<Sharing>("/sharing"); setData(value);
    if (!initialized.current) { setName(value.name); setHost(value.host); initialized.current = true; }
  };
  useEffect(() => { let mounted = true; void reload().catch(e => { if (mounted) setError(e.message); }); return () => { mounted = false; }; }, []);
  const perform = async (work: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try { await work(); await reload(); await onRefresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "设备共享尚未完成"); }
    finally { pending.current = false; setBusy(false); }
  };
  const legacyContactIds = data?.contacts.filter(contact => contact.selected).map(contact => contact.id) || [];
  const contacts = data?.contacts.filter(contact => contact.canShare) || [];
  const grants = data?.grants || [];
  const existing = grants.find(grant => grant.recipientAddress === recipient.trim());
  const canListen = data?.addresses.includes(host);
  const saveListener = (contactIds = legacyContactIds) => api("/sharing", { enabled: true, name, host, contactIds });
  const edit = (grant: Grant) => {
    setRecipient(grant.recipientAddress); setSelected(grant.contactIds.filter(id => contacts.some(contact => contact.id === id))); setInvite(null);
  };
  return <section className="integration-section device-sharing" data-testid="device-sharing" aria-labelledby="device-sharing-title">
    <div className="integration-section-heading"><h3 id="device-sharing-title"><Monitor size={17} />共享这台 Mac</h3><span className={`device-state ${data?.state === "online" ? "online" : ""}`} data-testid="device-sharing-state">{data?.state === "online" ? "共享中" : data?.enabled ? "等待连接" : "未开启"}</span></div>
    <p className="integration-intro">选定 Agent 和接收设备即可共享。Agent 在这台 Mac 上用来源账号运行，沿用自己的工具权限和审批流程。</p>
    {data && <form className="connection-form" data-testid="device-sharing-form" onSubmit={event => { event.preventDefault(); void perform(async () => {
      setInvite(null);
      if (data.state !== "online" || name.trim() !== data.name || host !== data.host) await saveListener();
      setInvite(await api<Invitation>("/sharing/invite", { recipientAddress: recipient.trim(), contactIds: selected }));
    }); }}>
      <div className="device-sharing-fields"><label>设备名称<input required value={name} maxLength={80} data-testid="device-sharing-name" disabled={busy} onChange={e => setName(e.target.value)} /></label>
        <label>本机 Tailscale 地址<select required value={host} disabled={busy} data-testid="device-sharing-address" onChange={e => setHost(e.target.value)}>{!data.addresses.length && <option value="">请先连接 Tailscale</option>}{data.addresses.map(address => <option key={address}>{address}</option>)}</select></label></div>
      <label>接收设备的 Tailscale IPv4<input required maxLength={15} value={recipient} disabled={busy} data-testid="device-sharing-recipient" placeholder="100.x.x.x" onChange={event => { setRecipient(event.target.value); setInvite(null); }} /></label>
      <fieldset className="device-sharing-contacts" disabled={busy}><legend>共享给这台设备的 Agent</legend>{contacts.length ? contacts.map(contact => <label key={contact.id} className="device-sharing-contact"><input type="checkbox" checked={selected.includes(contact.id)} data-testid={`device-share-${contact.id}`} onChange={e => { setSelected(current => e.target.checked ? [...current, contact.id] : current.filter(id => id !== contact.id)); setInvite(null); }} /><span>{contact.name}</span></label>) : <p className="field-help">先添加一位本机助手或连接的 Agent。</p>}</fieldset>
      {!data.addresses.length && <p className="integration-note">尚未检测到 Tailscale 地址。连接后关闭并重新打开设置，即可继续。</p>}
      <div className="form-actions"><button className="integration-button" disabled={busy || !canListen || !recipient.trim() || !selected.length} data-testid="device-sharing-save"><Share2 size={14} />{busy ? "正在保存…" : existing ? "更新共享邀请" : "生成共享邀请"}</button>
        {data.enabled ? <button type="button" className="text-button" disabled={busy} data-testid="device-sharing-disable" onClick={() => void perform(async () => { setInvite(null); await api("/sharing", { enabled: false }); })}>暂停全部共享</button>
          : (grants.length > 0 || legacyContactIds.length > 0) && <button type="button" className="text-button" disabled={busy || !canListen} data-testid="device-sharing-resume" onClick={() => void perform(async () => { await saveListener(); })}>恢复共享</button>}</div>
    </form>}
    {invite && <div className="device-sharing-invite" data-testid="device-sharing-invite"><p>把邀请复制给接收设备。在另一台 Mac 的“设置 → 连接 → 其他设备”中粘贴。</p><div className="connection-form"><label>设备地址<input readOnly value={invite.url} data-testid="device-sharing-url" onFocus={e => e.target.select()} /></label><label>访问令牌<input readOnly type="password" autoComplete="off" value={invite.token} data-testid="device-sharing-token" onFocus={e => e.target.select()} /></label>
      <div className="form-actions"><button className="integration-button" disabled={busy} data-testid="device-sharing-copy" onClick={() => void perform(async () => { const bridge = desktopBridge(); if (bridge?.copyDeviceInvitation) await bridge.copyDeviceInvitation(invite.grantId); else await navigator.clipboard.writeText(JSON.stringify({ url: invite.url, token: invite.token })); setNotice("邀请已复制。在另一台 Mac 点“粘贴连接信息”即可填入。"); })}><Copy size={14} />复制邀请</button><button className="text-button" data-testid="device-sharing-hide-invite" onClick={() => setInvite(null)}>隐藏邀请</button></div></div></div>}
    {grants.length > 0 && <div className="device-sharing-requests"><h4>已共享的设备</h4>{grants.map(grant => <div className="integration-instance" key={grant.id}><span>{grant.recipientAddress}<small>{grant.contactIds.map(id => contacts.find(contact => contact.id === id)?.name).filter(Boolean).join("、") || "Agent 暂不可用"}</small></span>
      <div className="form-actions"><button className="text-button" disabled={busy} data-testid="device-sharing-edit-grant" onClick={() => edit(grant)}>编辑 Agent</button><button className="text-button" disabled={busy || data?.state !== "online"} data-testid="device-sharing-reveal" onClick={() => void perform(async () => { setInvite(await api<Invitation>("/sharing/invite", { grantId: grant.id })); })}>显示邀请</button><button className="text-button" disabled={busy} data-testid="device-sharing-revoke" onClick={() => void perform(async () => { await api("/sharing/invite", { grantId: grant.id, revoke: true }); if (invite?.grantId === grant.id) setInvite(null); if (existing?.id === grant.id) { setRecipient(""); setSelected([]); } })}>撤销</button></div>
    </div>)}</div>}
    {data?.enabled && legacyContactIds.length > 0 && <details className="device-sharing-requests"><summary>旧设备邀请</summary><p className="field-help">已连接的旧设备继续使用原有权限。接收设备可以粘贴新邀请来更新权限和保留聊天。</p><button className="text-button" disabled={busy || !canListen} data-testid="device-sharing-retire-legacy" onClick={() => void perform(async () => { await api("/sharing", { enabled: true, name, host, contactIds: [], trustedPeerAddresses: [] }); })}>停止旧目录共享</button></details>}
    {data?.requests?.length ? <details className="device-sharing-requests"><summary>来自其他设备的请求 · {data.requests.length}</summary>{data.requests.map(request => <div className="integration-instance" key={request.id}><span>{request.contactName}<small>{({ completed: "已回复", working: "正在处理", submitted: "等待处理", unknown: "需要核查", failed: "未完成", "input-required": "等待处理" } as Record<string, string>)[request.state] || request.state}</small></span><button className="text-button" data-testid="device-sharing-open-request" onClick={() => window.dispatchEvent(new CustomEvent("agentroom:open-device-request", { detail: request.threadId }))}>查看请求</button></div>)}</details> : null}
    {(error || data?.error) && <p className="error-text" role="alert" data-testid="device-sharing-error">{error || data?.error}</p>}
    {notice && <p className="integration-notice" role="status">{notice}</p>}
    <p className="integration-note">关闭窗口后仍可共享。退出 AgentRoom 或 Mac 休眠后，对方会看到离线。</p>
  </section>;
}
