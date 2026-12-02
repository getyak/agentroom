export async function friendImageDimensions(file: File): Promise<{ width: number; height: number } | undefined> {
  const header = new DataView(await file.arrayBuffer());
  if (file.type === "image/png") {
    if (header.byteLength >= 24 && header.getUint32(0) === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a &&
        header.getUint32(8) === 13 && header.getUint32(12) === 0x49484452) {
      return { width: header.getUint32(16), height: header.getUint32(20) };
    }
    return;
  }

  if (header.byteLength < 4 || header.getUint16(0) !== 0xffd8) return;
  let offset = 2;
  while (offset + 3 <= header.byteLength && header.getUint8(offset) === 0xff) {
    const marker = header.getUint8(++offset);
    if (marker === 0xff) continue;
    if (marker < 0xc0 || marker === 0xda || marker === 0xd9 || offset + 3 > header.byteLength) return;
    const length = header.getUint16(offset + 1);
    if (length < 2 || offset + 1 + length > header.byteLength) return;
    // The JPEG Start Of Frame segment contains the coded pixel dimensions.
    if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      return { width: header.getUint16(offset + 6), height: header.getUint16(offset + 4) };
    }
    offset += length + 1;
  }
}
