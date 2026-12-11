/* Generates a character-like GLB for the geometry optimizer test:
 *   fixtures/character.glb  dense skinned mesh, 2 materials, 2 morph targets,
 *                           1 animation, 2 PNG textures
 * Run: node scripts/make-geometry-fixture.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { Document, NodeIO } from '@gltf-transform/core';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', 'fixtures');
mkdirSync(fixtures, { recursive: true });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makePng(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      raw[offset++] = r;
      raw[offset++] = g;
      raw[offset++] = b;
      raw[offset++] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const N = Number(process.argv[2] ?? 120);
const withMorphs = process.argv[3] !== 'nomorph';
const colours = {
  skin: makePng(512, 512, (x, y) => [180 + ((x * 3) % 60), 120 + ((y * 2) % 70), 110 + ((x + y) % 40), 255]),
  cloth: makePng(512, 512, (x, y) => {
    const cell = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0;
    return cell ? [40, 70, 120, 255] : [20, 30, 60, 255];
  }),
};

const io = new NodeIO();
const doc = new Document();
const buffer = doc.createBuffer();
const scene = doc.createScene('Scene');

const hips = doc.createNode('Hips');
const spine = doc.createNode('Spine').setTranslation([0, 0.8, 0]);
hips.addChild(spine);
const chest = doc.createNode('Chest').setTranslation([0, 0.3, 0]);
spine.addChild(chest);
const head = doc.createNode('Head').setTranslation([0, 0.3, 0]);
chest.addChild(head);
const armL = doc.createNode('ArmL').setTranslation([0.3, 0.2, 0]);
chest.addChild(armL);
const armR = doc.createNode('ArmR').setTranslation([-0.3, 0.2, 0]);
chest.addChild(armR);

const meshNode = doc.createNode('Body');
scene.addChild(hips);
scene.addChild(meshNode);

const vertexCount = N * N;
const positions = new Float32Array(vertexCount * 3);
const normals = new Float32Array(vertexCount * 3);
const uvs = new Float32Array(vertexCount * 2);
const joints = new Uint16Array(vertexCount * 4);
const weights = new Float32Array(vertexCount * 4);
const smile = new Float32Array(vertexCount * 3);
const blink = new Float32Array(vertexCount * 3);
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    const i = y * N + x;
    const u = x / (N - 1);
    const v = y / (N - 1);
    const angle = (u - 0.5) * Math.PI * 1.6;
    const radius = 0.35 + v * 0.05;
    positions[i * 3] = Math.sin(angle) * radius;
    positions[i * 3 + 1] = v * 1.7;
    positions[i * 3 + 2] = Math.cos(angle) * radius * 0.6;
    normals[i * 3] = Math.sin(angle);
    normals[i * 3 + 1] = 0;
    normals[i * 3 + 2] = Math.cos(angle);
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
    const joint = v > 0.6 ? 2 : v > 0.25 ? 1 : 0;
    joints.set([joint, 0, 0, 0], i * 4);
    weights.set([1, 0, 0, 0], i * 4);
    smile[i * 3 + 1] = v > 0.85 ? 0.02 : 0;
    blink[i * 3 + 2] = v > 0.9 ? 0.01 : 0;
  }
}

function accessor(name, type, array) {
  return doc.createAccessor(name).setType(type).setArray(array).setBuffer(buffer);
}

const indexRows = N - 1;
const indices = new Uint32Array(indexRows * (N - 1) * 6);
let cursor = 0;
for (let y = 0; y < N - 1; y++) {
  for (let x = 0; x < N - 1; x++) {
    const a = y * N + x;
    indices[cursor++] = a;
    indices[cursor++] = a + N;
    indices[cursor++] = a + 1;
    indices[cursor++] = a + 1;
    indices[cursor++] = a + N;
    indices[cursor++] = a + N + 1;
  }
}

const ibm = new Float32Array(5 * 16);
for (let i = 0; i < 5; i++) ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], i * 16);
const skin = doc
  .createSkin('Skin')
  .addJoint(hips)
  .addJoint(spine)
  .addJoint(chest)
  .addJoint(armL)
  .addJoint(armR)
  .setInverseBindMatrices(accessor('IBM', 'MAT4', ibm));

const skinTexture = doc.createTexture('Skin').setImage(colours.skin).setMimeType('image/png');
const clothTexture = doc.createTexture('Cloth').setImage(colours.cloth).setMimeType('image/png');
const skinMaterial = doc
  .createMaterial('Skin')
  .setBaseColorTexture(skinTexture)
  .setMetallicFactor(0)
  .setRoughnessFactor(0.7);
const clothMaterial = doc
  .createMaterial('Cloth')
  .setBaseColorTexture(clothTexture)
  .setAlphaMode('OPAQUE')
  .setMetallicFactor(0)
  .setRoughnessFactor(0.9);

const shared = {
  POSITION: accessor('POSITION', 'VEC3', positions),
  NORMAL: accessor('NORMAL', 'VEC3', normals),
  TEXCOORD_0: accessor('TEXCOORD_0', 'VEC2', uvs),
  JOINTS_0: accessor('JOINTS_0', 'VEC4', joints),
  WEIGHTS_0: accessor('WEIGHTS_0', 'VEC4', weights),
};

function makePrimitive(name, material) {
  const primitive = doc.createPrimitive().setMaterial(material);
  for (const [key, value] of Object.entries(shared)) primitive.setAttribute(key, value);
  primitive.setIndices(doc.createAccessor(`${name}-indices`).setType('SCALAR').setArray(indices).setBuffer(buffer));
  if (withMorphs) {
    const targetA = doc.createPrimitiveTarget('smile');
    targetA.setAttribute('POSITION', accessor('smile', 'VEC3', smile));
    const targetB = doc.createPrimitiveTarget('blink');
    targetB.setAttribute('POSITION', accessor('blink', 'VEC3', blink));
    primitive.addTarget(targetA);
    primitive.addTarget(targetB);
  }
  return primitive;
}

const mesh = doc
  .createMesh('BodyMesh')
  .addPrimitive(makePrimitive('skin', skinMaterial))
  .addPrimitive(makePrimitive('cloth', clothMaterial));
mesh.setWeights([0, 0]);
meshNode.setMesh(mesh).setSkin(skin);

// One animation so animation buffers are part of the file.
const anim = doc.createAnimation('Idle');
const times = new Float32Array(60);
for (let i = 0; i < 60; i++) times[i] = i / 30;
const rotations = new Float32Array(60 * 4);
for (let i = 0; i < 60; i++) {
  const t = (i / 60) * Math.PI * 2;
  rotations.set([Math.sin(t / 2), 0, 0, Math.cos(t / 2)], i * 4);
}
anim.addSampler(
  doc
    .createAnimationSampler('chest-rot')
    .setInput(accessor('anim-time', 'SCALAR', times))
    .setOutput(accessor('anim-rot', 'VEC4', rotations))
    .setInterpolation('LINEAR'),
).addChannel(doc.createAnimationChannel().setTargetNode(chest).setTargetPath('rotation'));

const bytes = await io.writeBinary(doc);
const name = withMorphs ? 'character.glb' : 'character-nomorph.glb';
writeFileSync(join(fixtures, name), bytes);
console.log(`GLB ${(bytes.byteLength / 1024 / 1024).toFixed(2)} MB · ${vertexCount} vertices · ${indices.length / 3} triangles · fixtures/${name}`);
