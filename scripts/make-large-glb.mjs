#!/usr/bin/env node
/* Builds a valid GLB with a very large POSITION buffer and a few embedded PNG
 * textures. Used to prove that the streaming optimizer does not load the whole
 * binary into the JS heap. */

import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}

function makePng(width, height, offset) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      const wave = (x + y + offset) % 256;
      raw[p] = (wave * 3 + x) % 256;
      raw[p + 1] = (y * 2 + offset) % 256;
      raw[p + 2] = (x * 2 + y) % 256;
      raw[p + 3] = x < width / 2 ? 255 : (x + y) % 256;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const targetMb = Number(process.argv[2] ?? 230);
const output = process.argv[3] ?? 'fixtures/large-test.glb';
const textureSize = Number(process.argv[4] ?? 2048);

const images = [makePng(textureSize, textureSize, 0), makePng(textureSize, textureSize, 90)];
const vertexBytes = Math.max(12, targetMb * 1024 * 1024 - 4096);
const vertexCount = Math.floor(vertexBytes / 12);
const geometry = Buffer.alloc(vertexCount * 12); // zeros, never touched by the optimizer
for (let i = 0; i < Math.min(vertexCount, 256); i++) {
  geometry.writeFloatLE((i % 16) * 0.2, i * 12);
  geometry.writeFloatLE(Math.floor(i / 16) * 0.2, i * 12 + 4);
}

const json = {
  asset: { version: '2.0', generator: 'mmd-vrm-forge large fixture' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0, name: 'LargeMesh' }],
  meshes: [
    {
      name: 'LargeMesh',
      primitives: [
        {
          attributes: { POSITION: 0, TEXCOORD_0: 1 },
          material: 0,
          mode: 4,
        },
      ],
    },
  ],
  materials: [
    {
      name: 'AlphaBody',
      alphaMode: 'BLEND',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicRoughnessTexture: { index: 1 },
      },
    },
  ],
  textures: [{ source: 0 }, { source: 1 }],
  images: images.map((_, index) => ({ bufferView: 2 + index, mimeType: 'image/png', name: `tex-${index}.png` })),
  accessors: [
    {
      bufferView: 0,
      componentType: 5126,
      count: vertexCount,
      type: 'VEC3',
      min: [0, 0, 0],
      max: [4, 4, 0],
    },
    {
      bufferView: 1,
      componentType: 5126,
      count: vertexCount,
      type: 'VEC2',
    },
  ],
  bufferViews: [
    { buffer: 0, byteOffset: 0, byteLength: geometry.length },
    { buffer: 0, byteOffset: geometry.length, byteLength: 0 },
  ],
  buffers: [{ byteLength: 0 }],
};

// TEXCOORD_0 needs data; point it at the end of the geometry buffer (the last
// 8 bytes) so the file stays valid without another large allocation.
json.bufferViews[1].byteOffset = geometry.length - 8;
json.bufferViews[1].byteLength = 8;
json.accessors[1].count = 1;

let offset = geometry.length;
const imageViews = images.map((image) => {
  const view = { buffer: 0, byteOffset: offset, byteLength: image.length };
  offset += image.length;
  const pad = (4 - (offset % 4)) % 4;
  offset += pad;
  return view;
});
json.bufferViews.push(...imageViews);

const bin = Buffer.alloc(offset);
geometry.copy(bin, 0);
let cursor = geometry.length;
for (const image of images) {
  image.copy(bin, cursor);
  cursor += image.length;
  cursor += (4 - (cursor % 4)) % 4;
}
json.buffers[0].byteLength = bin.length;

let jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
if (jsonPad) jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc(jsonPad, 0x20)]);
const binPad = (4 - (bin.length % 4)) % 4;
const paddedBin = binPad ? Buffer.concat([bin, Buffer.alloc(binPad)]) : bin;

const total = 12 + 8 + jsonBytes.length + 8 + paddedBin.length;
const header = Buffer.alloc(20);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(total, 8);
header.writeUInt32LE(jsonBytes.length, 12);
header.writeUInt32LE(0x4e4f534a, 16);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(paddedBin.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);

const glb = Buffer.concat([header, jsonBytes, binHeader, paddedBin]);
writeFileSync(output, glb);
console.log(
  JSON.stringify(
    {
      output,
      fileMb: (glb.length / 1024 / 1024).toFixed(1),
      vertices: vertexCount,
      textures: images.map((image) => `${textureSize}px ${(image.length / 1024).toFixed(0)} KB`),
    },
    null,
    2,
  ),
);
