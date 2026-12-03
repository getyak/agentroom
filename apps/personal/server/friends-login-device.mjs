export const friendsLoginDeviceHeader = 'x-agentroom-client-device';

export function loginDeviceName(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) return;
  const name = value.trim().normalize('NFC');
  // Keep the full 100-session response within older iPhone clients' 32 KiB limit.
  return name && Buffer.byteLength(JSON.stringify(name)) <= 96 ? name : undefined;
}

export function readFriendsLoginDevice(headers, browser) {
  if (browser) {
    const agent = headers['user-agent'];
    if (typeof agent !== 'string' || agent.length > 1024) return;
    const name = [
      [/Edg(?:A|iOS)?\//, 'Edge'], [/OPR\//, 'Opera'], [/(?:Firefox|FxiOS)\//, 'Firefox'],
      [/(?:Chrome|CriOS|Chromium)\//, 'Chrome'], [/Version\/.*Safari\//, 'Safari'],
    ].find(([pattern]) => pattern.test(agent))?.[1];
    if (!name) return;
    const system = [
      [/iPad/, 'iPadOS'], [/iPhone|iPod/, 'iOS'], [/Android/, 'Android'], [/CrOS/, 'ChromeOS'],
      [/Windows/, 'Windows'], [/Macintosh|Mac OS X/, 'macOS'], [/Linux/, 'Linux'],
    ].find(([pattern]) => pattern.test(agent))?.[1];
    // Safari on iPad can send the same Macintosh User-Agent as Safari on a Mac.
    const identifiableSystem = system && !(name === 'Safari' && system === 'macOS');
    return { kind: 'browser', name: identifiableSystem ? [name, system].join(' · ') : name };
  }
  const value = headers[friendsLoginDeviceHeader];
  if (typeof value !== 'string' || value.length > 300) return;
  const [kind, encoded = '', extra] = value.split(':');
  if (!['mac', 'iphone', 'ipad'].includes(kind) || extra !== undefined) return;
  if (!encoded) return { kind };
  try {
    const name = loginDeviceName(decodeURIComponent(encoded));
    if (name) return { kind, name };
  } catch {
    // Older or malformed client metadata must not prevent account sign-in.
  }
}
