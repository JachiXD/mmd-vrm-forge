#!/usr/bin/env node
/* Structural validation for a GLB produced by the texture optimizer.
 * Usage: node scripts/validate-optimized.mjs <input.glb> <output.glb> */

import { readFileSync } from 'node:fs';

function parse(file) {
  const bytes = readFileSync(file);
  if (bytes.readUInt32LE(0) !== 0x46546c67) throw new Error('Not a GLB');
  if (bytes.readUInt32LE(4) !== 2) throw new Error('Not glTF 2.0');
  const total = bytes.readUInt32LE(8);
  if (total !== bytes.length) throw new Error(`Header length ${total} != file size ${bytes.length}`);
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= total) {
    const length = bytes.readUInt32LE(offset);
    const type = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (type === 0x4e4f534a) json = JSON.parse(bytes.subarray(start, start + length).toString('utf8'));
    if (type === 0x004e4942) bin = bytes.subarray(start, start + length);
    offset = start + length;
  }
  if (!json || !bin) throw new Error('Missing JSON or BIN chunk');
  return { bytes, json, bin };
}

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error('Usage: node scripts/validate-optimized.mjs <input.glb> <output.glb>');
  process.exit(2);
}

const input = parse(inputPath);
const output = parse(outputPath);
const problems = [];
const notes = [];

const j = output.json;
const views = j.bufferViews ?? [];
const accessors = j.accessors ?? [];
const images = j.images ?? [];
const textures = j.textures ?? [];

if (output.bin.length !== j.buffers?.[0]?.byteLength) {
  problems.push(`buffer byteLength ${j.buffers?.[0]?.byteLength} != BIN chunk ${output.bin.length}`);
}
for (let i = 0; i < views.length; i++) {
  const v = views[i];
  const start = v.byteOffset ?? 0;
  if (start + v.byteLength > output.bin.length) problems.push(`bufferView ${i} is outside the BIN chunk`);
}

const components = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const typeSizes = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
for (let i = 0; i < accessors.length; i++) {
  const a = accessors[i];
  const view = views[a.bufferView];
  if (!view) {
    problems.push(`accessor ${i} has no bufferView`);
    continue;
  }
  const element = components[a.componentType] * typeSizes[a.type];
  const stride = view.byteStride ?? element;
  const needed = (a.byteOffset ?? 0) + stride * (a.count - 1) + element;
  if (needed > view.byteLength) problems.push(`accessor ${i} needs ${needed} bytes but its view has ${view.byteLength}`);
}

const before = input.json;
for (let i = 0; i < (before.accessors?.length ?? 0); i++) {
  if (before.accessors[i].count !== accessors[i]?.count) {
    problems.push(`accessor ${i} count changed from ${before.accessors[i].count} to ${accessors[i]?.count}`);
  }
}
if ((before.meshes?.length ?? 0) !== (j.meshes?.length ?? 0)) problems.push('mesh count changed');
if ((before.materials?.length ?? 0) !== (j.materials?.length ?? 0)) problems.push('material count changed');
if ((before.skins?.length ?? 0) !== (j.skins?.length ?? 0)) problems.push('skin count changed');
if ((before.animations?.length ?? 0) !== (j.animations?.length ?? 0)) problems.push('animation count changed');
for (let i = 0; i < (before.materials?.length ?? 0); i++) {
  const a = JSON.stringify(before.materials[i]);
  const b = JSON.stringify(j.materials[i]);
  if (a !== b) problems.push(`material ${i} JSON changed`);
}

let webpTextures = 0;
for (const [ti, texture] of textures.entries()) {
  const webp = texture.extensions?.EXT_texture_webp;
  const source = typeof texture.source === 'number' ? texture.source : webp?.source;
  if (typeof source !== 'number') {
    problems.push(`texture ${ti} has no image source`);
    continue;
  }
  if (webp) webpTextures++;
  const image = images[source];
  if (!image) {
    problems.push(`texture ${ti} points at a missing image`);
    continue;
  }
  const view = views[image.bufferView];
  if (!view) {
    problems.push(`image ${source} has no bufferView`);
    continue;
  }
  const data = output.bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
  const magic = data.subarray(0, 12).toString('latin1');
  if (image.mimeType === 'image/webp') {
    if (!magic.startsWith('RIFF') || !magic.includes('WEBP')) problems.push(`image ${source} is not WebP data`);
    if (webpTextures === 0) problems.push('WebP image is not referenced by EXT_texture_webp');
    const chunk = data.subarray(12, 16).toString('latin1');
    if (chunk === 'VP8X') {
      const alpha = (data[24] & 0x10) !== 0;
      notes.push(`image ${source}: ${view.byteLength} B WebP VP8X alpha=${alpha}`);
      if (!alpha && input.json.images?.[source]?.mimeType === 'image/png') {
        notes.push(`image ${source}: source PNG may have alpha; check the alpha flag above`);
      }
    } else {
      notes.push(`image ${source}: ${view.byteLength} B WebP (${chunk})`);
    }
  } else {
    notes.push(`image ${source}: kept ${image.mimeType} (${view.byteLength} B)`);
  }
}

const used = new Set(j.extensionsUsed ?? []);
if (webpTextures > 0 && !used.has('EXT_texture_webp')) problems.push('EXT_texture_webp missing from extensionsUsed');

notes.push(`input ${input.bytes.length} B -> output ${output.bytes.length} B`);
notes.push(`textures ${textures.length}, webp textures ${webpTextures}`);
notes.push(`bufferViews ${views.length}, accessors ${accessors.length}`);

console.log(notes.join('\n'));
if (problems.length > 0) {
  console.error('\nPROBLEMS:\n' + problems.map((p) => `- ${p}`).join('\n'));
  process.exit(1);
}
console.log('\nOK: structure, accessors, images and materials are consistent.');
