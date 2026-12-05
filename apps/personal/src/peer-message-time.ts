export const peerMessageDay = new Intl.DateTimeFormat("zh-CN", { dateStyle: "long" });
export const peerMessageTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });

export function startsPeerMessageDay(day: Date, previous: Date) {
  return Number.isFinite(day.getTime()) && day.toDateString() !== previous.toDateString();
}
