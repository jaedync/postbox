// Small valid files of each kind, made in code so the repository holds no binary fixtures.
import { deflateSync } from 'node:zlib';
import { crc32 } from 'node:zlib';

export function png(width, height, [r, g, b]) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * (width * 3 + 1) + 1 + x * 3;
    const light = (Math.floor(x / 20) + Math.floor(y / 20)) % 2 ? 1 : 0.86;
    rows.set([r * light, g * light, b * light], at);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

export function wav(seconds, rate = 8000) {
  const count = seconds * rate;
  const out = Buffer.alloc(44 + count * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + count * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) out.writeInt16LE(Math.round(Math.sin(i / 6) * 12000 * Math.sin(i / count * Math.PI)), 44 + i * 2);
  return out;
}

export function pdf(lines) {
  const text = `BT /F1 28 Tf 72 700 Td ${lines.map((line) => `(${line}) Tj 0 -40 Td`).join(' ')} ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n'; const at = [];
  objects.forEach((body, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const table = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`);
}

/** A cube as binary glTF. */
export function glb() {
  const corners = []; const faces = [];
  for (const axis of [0, 1, 2]) for (const side of [-1, 1]) {
    const first = corners.length;
    for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const at = [0, 0, 0]; at[axis] = side; at[(axis + 1) % 3] = u; at[(axis + 2) % 3] = v;
      corners.push(at);
    }
    faces.push(...(side > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((n) => first + n));
  }
  const points = Buffer.from(new Float32Array(corners.flat()).buffer);
  const order = Buffer.from(new Uint16Array(faces).buffer);
  const pad = (data, fill) => Buffer.concat([data, Buffer.alloc((4 - data.length % 4) % 4, fill)]);
  const json = pad(Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.1, 0.3, 0.8, 1], metallicFactor: 0.1 } }],
    buffers: [{ byteLength: points.length + order.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: points.length }, { buffer: 0, byteOffset: points.length, byteLength: order.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: corners.length, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] },
      { bufferView: 1, componentType: 5123, count: faces.length, type: 'SCALAR' }] })), 0x20);
  const data = pad(Buffer.concat([points, order]), 0);
  const u32 = (...numbers) => { const out = Buffer.alloc(numbers.length * 4); numbers.forEach((n, i) => out.writeUInt32LE(n, i * 4)); return out; };
  return Buffer.concat([u32(0x46546c67, 2, 28 + json.length + data.length, json.length, 0x4e4f534a), json, u32(data.length, 0x004e4942), data]);
}
