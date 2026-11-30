const matrixId = /^@[^:\s/?#]+:[^\s/?#]+$/u;

export function matrixFriendLink(mxid: string) {
  return `https://matrix.to/#/${encodeURIComponent(mxid)}`;
}

export function matrixFriendAddress(input: string) {
  const value = input.trim();
  if (matrixId.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://matrix.to' || url.pathname !== '/' || url.username || url.password ||
        url.search || !url.hash.startsWith('#/')) return null;
    const mxid = decodeURIComponent(url.hash.slice(2).replace(/\?.*$/, ''));
    return matrixId.test(mxid) ? mxid : null;
  } catch {
    return null;
  }
}
