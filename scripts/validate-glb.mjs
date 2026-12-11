/* Structural validation for the files produced by the app.
 * Usage: node scripts/validate-glb.mjs <file> [glb|vrm] */
import { readFileSync } from 'node:fs';

const path = process.argv[2];
const expectVrm = process.argv[3] === 'vrm';
if (!path) {
  console.error('Usage: node scripts/validate-glb.mjs <file> [glb|vrm]');
  process.exit(2);
}

const bytes = readFileSync(path);
const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
if (view.getUint32(0, true) !== 0x46546c67) throw new Error('Not a GLB: bad magic');
if (view.getUint32(4, true) !== 2) throw new Error('Not glTF 2.0');

let offset = 12;
let json = null;
let bin = null;
while (offset + 8 <= bytes.byteLength) {
  const length = view.getUint32(offset, true);
  const type = view.getUint32(offset + 4, true);
  const start = offset + 8;
  if (type === 0x4e4f534a) json = JSON.parse(bytes.subarray(start, start + length).toString('utf8'));
  if (type === 0x004e4942) bin = bytes.subarray(start, start + length);
  offset = start + length + ((4 - (length % 4)) % 4);
}
if (!json) throw new Error('No JSON chunk');

const result = {
  bytes: bytes.byteLength,
  nodes: json.nodes?.length ?? 0,
  meshes: json.meshes?.length ?? 0,
  skins: json.skins?.length ?? 0,
  materials: json.materials?.length ?? 0,
  textures: json.textures?.length ?? 0,
  images: json.images?.length ?? 0,
  animations: json.animations?.length ?? 0,
  extensionsUsed: json.extensionsUsed ?? [],
};

let morphTargets = 0;
let triangles = 0;
const accessors = json.accessors ?? [];
for (const mesh of json.meshes ?? []) {
  for (const primitive of mesh.primitives ?? []) {
    morphTargets += primitive.targets?.length ?? 0;
    const idx = primitive.indices ?? primitive.attributes?.POSITION;
    if (idx !== undefined) triangles += Math.floor((accessors[idx]?.count ?? 0) / 3);
  }
}
result.morphTargets = morphTargets;
result.triangles = triangles;

if (!json.meshes?.length) throw new Error('Output has no meshes');
if (!json.images?.length) throw new Error('Output has no embedded images');
if (!bin || bin.byteLength === 0) throw new Error('Output has no BIN chunk');
for (const image of json.images) {
  if (image.bufferView === undefined) throw new Error('Image is not embedded in the GLB');
  if (!image.mimeType) throw new Error('Image has no mime type');
}

if (expectVrm) {
  const isV1 = Boolean(json.extensions?.VRMC_vrm);
  const vrm = isV1 ? json.extensions?.VRMC_vrm : json.extensions?.VRM;
  if (!vrm) throw new Error('VRM extension is missing from the output');
  if (!(json.extensionsUsed ?? []).includes(isV1 ? 'VRMC_vrm' : 'VRM')) {
    throw new Error('VRM extension is missing from extensionsUsed');
  }
  const nodeCount = json.nodes?.length ?? 0;
  const textureCount = json.textures?.length ?? 0;
  const humanBones = isV1
    ? Object.entries(vrm.humanoid?.humanBones ?? {}).map(([bone, value]) => ({ bone, node: value.node }))
    : vrm.humanoid?.humanBones ?? [];
  for (const bone of humanBones) {
    if (!(bone.node >= 0 && bone.node < nodeCount)) throw new Error(`Humanoid node ${bone.node} is out of range`);
  }
  if (isV1) {
    for (const group of Object.values(vrm.expressions?.preset ?? {})) {
      for (const bind of group.morphTargetBinds ?? []) {
        if (!(bind.node >= 0 && bind.node < nodeCount)) throw new Error(`Expression bind node ${bind.node} is out of range`);
      }
    }
  } else {
    const binds = vrm.blendShapeMaster?.blendShapeGroups ?? [];
    for (const group of binds) {
      for (const bind of group.binds ?? []) {
        if (!(bind.mesh >= 0 && bind.mesh < nodeCount)) throw new Error(`Blend shape bind node ${bind.mesh} is out of range`);
      }
    }
    const props = vrm.materialProperties ?? [];
    if (props.length !== (json.materials?.length ?? 0)) {
      throw new Error(`materialProperties length ${props.length} != material count ${json.materials?.length ?? 0}`);
    }
    for (const prop of props) {
      for (const textureIndex of Object.values(prop.textureProperties ?? {})) {
        if (textureIndex >= 0 && !(textureIndex < textureCount)) {
          throw new Error(`MToon texture index ${textureIndex} is out of range`);
        }
      }
    }
  }
  for (const material of json.materials ?? []) {
    const mtoon = material.extensions?.VRMC_materials_mtoon;
    if (!mtoon) continue;
    for (const [key, value] of Object.entries(mtoon)) {
      if (!/Texture$/.test(key) || !value || typeof value !== 'object') continue;
      if (value.index >= 0 && !(value.index < textureCount)) {
        throw new Error(`MToon texture index ${value.index} is out of range`);
      }
    }
  }
  result.vrm = {
    specVersion: isV1 ? vrm.specVersion ?? '1.0' : '0.0',
    metaTitle: isV1 ? vrm.meta?.name ?? null : vrm.meta?.title ?? null,
    humanBones: humanBones.length,
    expressions: isV1
      ? Object.keys(vrm.expressions?.preset ?? {}).length + Object.keys(vrm.expressions?.custom ?? {}).length
      : vrm.blendShapeMaster?.blendShapeGroups?.length ?? 0,
    materialProperties: isV1 ? null : vrm.materialProperties?.length ?? 0,
    textureSlots: isV1
      ? Object.keys(json.materials?.[0]?.extensions?.VRMC_materials_mtoon ?? {}).filter((k) => /Texture$/.test(k))
      : Object.keys(vrm.materialProperties?.[0]?.textureProperties ?? {}),
  };
  if (!result.vrm.metaTitle) throw new Error('VRM meta name is missing');
  if (isV1 && !json.extensionsUsed.includes('VRMC_materials_mtoon')) {
    throw new Error('VRMC_materials_mtoon is missing from extensionsUsed');
  }
}

console.log(JSON.stringify(result, null, 2));
