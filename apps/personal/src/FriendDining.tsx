import { useEffect, useRef, useState, type FormEvent } from "react";
import { friendAction, friendError } from "./friend-api";
import { key } from "./api";

export type DiningPlan = {
  id: string;
  publicArea: string;
  currency: string;
  state: "collecting" | "searching" | "finished" | "cancelled" | "expired" | "failed";
  total: number;
  received: number;
  submitted: boolean;
};

const dietOptions = [
  ["vegetarian", "素食"], ["vegan", "纯素"], ["halal", "清真"], ["kosher", "犹太洁食"],
  ["gluten-free", "无麸质"], ["dairy-free", "无乳制品"], ["peanut-free", "无花生"],
] as const;

type Location = { latitude: number; longitude: number };
export type DiningArea = { publicArea: string; currency: string };
const areaKey = (area: DiningArea) => JSON.stringify([area.publicArea, area.currency]);

function parseLocation(value: string): Location | null {
  const [lat, lon, extra] = value.trim().split(/[,，]/).map(part => part.trim());
  if (!lat || !lon || extra !== undefined || ![lat, lon].every(part => /^[+-]?\d+(?:\.\d+)?$/.test(part))) return null;
  const latitude = Number(lat), longitude = Number(lon);
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
}

export function FriendDining({ groupId, actorCode, owner, plan, areas, agents, reload }: {
  groupId: string;
  actorCode: string;
  owner: boolean;
  plan: DiningPlan | null;
  areas: DiningArea[];
  agents: { id: string; name: string }[];
  reload: () => Promise<void>;
}) {
  const [area, setArea] = useState(areas[0] && areas.length === 1 ? areaKey(areas[0]) : "");
  const [agentId, setAgentId] = useState(agents.length === 1 ? agents[0]?.id ?? "" : "");
  const [budget, setBudget] = useState("");
  const [diets, setDiets] = useState<string[]>([]);
  const [precision, setPrecision] = useState<"area" | "precise" | "none">("area");
  const [position, setPosition] = useState<Location | null>(null);
  const [coordinateText, setCoordinateText] = useState("");
  const [distance, setDistance] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const locked = useRef(false);
  const startIdentity = useRef<{ draft: string; id: string }>(null);
  const locationToken = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; locationToken.current++; };
  }, []);

  const pending = plan?.state === "collecting" || plan?.state === "searching";
  const actualPosition = coordinateText ? parseLocation(coordinateText) : position;
  const call = async (action: string, input: Record<string, unknown>) => {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await friendAction(action, { groupId, actorCode, ...input });
      if (mounted.current) {
        if (action === "dining-start") startIdentity.current = null;
        locationToken.current++;
        setPosition(null);
        setCoordinateText("");
        setLocating(false);
        setBudget("");
        setDistance("");
        setDiets([]);
        setEditing(false);
        await reload();
      }
      return true;
    } catch (cause) {
      if (mounted.current) setError(friendError(cause));
      return false;
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const start = (event: FormEvent) => {
    event.preventDefault();
    const selected = areas.find(item => areaKey(item) === area);
    if (!selected) return;
    const draft = { ...selected, agentId };
    const fingerprint = JSON.stringify(draft);
    if (startIdentity.current?.draft !== fingerprint) startIdentity.current = { draft: fingerprint, id: key() };
    void call("dining-start", { ...draft, clientId: startIdentity.current.id });
  };

  const locate = () => {
    if (!navigator.geolocation) return setError("这个客户端无法获取当前位置，可以手动输入地图坐标。");
    setLocating(true);
    setError("");
    const turn = ++locationToken.current;
    const current = () => mounted.current && turn === locationToken.current;
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      if (!current()) return;
      setLocating(false);
      setCoordinateText("");
      setPosition({ latitude: coords.latitude, longitude: coords.longitude });
    }, () => {
      if (!current()) return;
      setLocating(false);
      setError("无法读取当前位置，可以手动输入地图坐标。");
    }, { enableHighAccuracy: precision === "precise", maximumAge: 0, timeout: 10_000 });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!plan || (!actualPosition && precision !== "none")) return;
    const coarse = (value: number) => Math.round(value * 50) / 50;
    const origin = precision === "area" && actualPosition
      ? { latitude: coarse(actualPosition.latitude), longitude: coarse(actualPosition.longitude) }
      : actualPosition;
    void call("dining-submit", { planId: plan.id, input: {
      origin: precision === "none" ? null : { ...origin, precision },
      budget: budget ? Number(budget) : null, diets, maxDistanceKm: precision === "none" ? null : Number(distance),
    } });
  };

  if (!plan && (!owner || !agents.length || !areas.length)) return null;
  const summary = !plan ? "安排聚餐" : plan.state === "collecting"
    ? `聚餐 · 已收到 ${plan.received} / ${plan.total} 人的条件`
    : { searching: "聚餐 · 正在查找餐厅", finished: "聚餐 · 已返回结果", cancelled: "聚餐 · 已取消",
      expired: "聚餐 · 已过期", failed: "聚餐 · 查找失败" }[plan.state];
  return <details className="friends-card" data-testid="friends-dining" open={pending || undefined}>
    <summary data-testid="friends-dining-toggle">{summary}</summary>
    {plan && <small className="friends-muted">{plan.publicArea} · {plan.currency}</small>}
    {owner && !pending && agents.length > 0 && areas.length > 0 && <form onSubmit={start} className="friends-dining-form">
      <label className="friends-field">公开查找范围<select required value={area} onChange={event => setArea(event.target.value)}
        data-testid="friends-dining-area"><option value="">选择地区</option>
        {areas.map(item => <option value={areaKey(item)} key={areaKey(item)}>{item.publicArea} · {item.currency}</option>)}</select></label>
      <label className="friends-field">查找餐厅的 Agent<select required value={agentId} data-testid="friends-dining-agent"
        onChange={event => setAgentId(event.target.value)}><option value="">选择 Agent</option>
        {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label>
      <button type="submit" className="friends-button primary" disabled={busy} data-testid="friends-dining-start">请大家提交条件</button>
    </form>}
    {plan?.state === "collecting" && (!plan.submitted || editing) && <form className="friends-dining-form" autoComplete="off" onSubmit={submit}>
      <label className="friends-field">每人预算上限（{plan.currency}）<input type="number" min={1} max={1000000} step={1}
        placeholder="留空表示不限" value={budget} onChange={event => setBudget(event.target.value)} data-testid="friends-dining-budget" /></label>
      <fieldset className="friends-options"><legend>必须满足的饮食条件</legend>{dietOptions.map(([id, label]) => <label key={id}>
        <input type="checkbox" data-testid={`friends-dining-diet-${id}`} checked={diets.includes(id)}
          onChange={event => setDiets(current => event.target.checked ? [...current, id] : current.filter(diet => diet !== id))} />{label}
      </label>)}</fieldset>
      <label className="friends-field">出发位置<select value={precision} onChange={event => {
        const choice = event.target.value;
        if (choice === "area" || choice === "precise" || choice === "none") setPrecision(choice);
      }} data-testid="friends-dining-precision"><option value="area">只提供大致区域</option>
        <option value="precise">精确位置，仅用于距离计算</option><option value="none">不提供位置</option></select></label>
      {precision !== "none" && <>
      <div className="friends-actions">
        <button type="button" onClick={locate} disabled={locating || busy} className="friends-button" data-testid="friends-dining-locate">
          {locating ? "正在读取位置…" : "使用当前位置"}</button>
        {position && !coordinateText && <small role="status" data-testid="friends-dining-location-ready">已选位置</small>}
      </div>
      <label className="friends-field">或粘贴地图坐标（纬度, 经度）<input placeholder="纬度, 经度" maxLength={48}
        value={coordinateText} onChange={event => setCoordinateText(event.target.value)} data-testid="friends-dining-coordinates" /></label>
      <label className="friends-field">最远直线距离（公里）<input required type="number" min={1} max={100} step="any" value={distance}
        onChange={event => setDistance(event.target.value)} data-testid="friends-dining-distance" /></label>
      </>}
      <small className="friends-muted">群里只显示提交进度和推荐餐厅。</small>
      <button type="submit" disabled={busy || (precision !== "none" && !actualPosition)} className="friends-button primary"
        data-testid="friends-dining-submit">私下提交条件</button>
    </form>}
    {plan?.state === "collecting" && plan.submitted && !editing && <button type="button" disabled={busy} className="friends-button"
      onClick={() => setEditing(true)} data-testid="friends-dining-edit">重新填写我的条件</button>}
    {plan && pending && <button type="button" disabled={busy} className="friends-text" data-testid="friends-dining-withdraw"
      onClick={() => void call("dining-withdraw", { planId: plan.id })}>{owner ? "取消本次安排" : "退出本次安排"}</button>}
    {error && <p className="friends-error" role="alert" data-testid="friends-dining-error">{error}</p>}
  </details>;
}
