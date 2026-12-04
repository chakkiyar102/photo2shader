// Reads the 35 mm-equivalent focal length (EXIF tag 0xA405) and the image
// orientation (0x0112) from a JPEG. No dependencies; returns {} when absent.
export function readExif(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return {};
  let p = 2;
  while (p + 4 < buf.length) {
    if (buf[p] !== 0xff) return {};
    const marker = buf[p + 1], len = buf.readUInt16BE(p + 2);
    if (marker === 0xe1 && buf.toString('latin1', p + 4, p + 10) === 'Exif\0\0') return parseTiff(buf.subarray(p + 10, p + 2 + len));
    if (marker === 0xda) return {}; // start of scan: no EXIF before image data
    p += 2 + len;
  }
  return {};
}

function parseTiff(t) {
  const le = t.toString('latin1', 0, 2) === 'II';
  const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const out = {};
  const ifd = (off, visit) => {
    if (off <= 0 || off + 2 > t.length) return;
    const n = u16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > t.length) return;
      visit(u16(e), u16(e + 2), e + 8);
    }
  };
  ifd(u32(4), (tag, type, val) => {
    if (tag === 0x0112) out.orientation = u16(val);
    if (tag === 0x8769) {
      ifd(u32(val), (tag2, type2, val2) => {
        if (tag2 === 0xa405 && type2 === 3) out.focal35mm = u16(val2) || undefined;
      });
    }
  });
  return out;
}

// Displayed pixel size and mime type of a PNG or JPEG (EXIF orientation 5-8
// swaps the axes, as browsers do); null for anything else.
export function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let p = 2; p + 9 < buf.length && buf[p] === 0xff; p += 2 + buf.readUInt16BE(p + 2)) {
    const m = buf[p + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
      let [width, height] = [buf.readUInt16BE(p + 7), buf.readUInt16BE(p + 5)];
      if (readExif(buf).orientation >= 5) [width, height] = [height, width];
      return { mime: 'image/jpeg', width, height };
    }
  }
  return null;
}
