import {
  Document,
  Logger,
  PropertyType,
  WebIO,
  type Node,
  type Texture,
} from '@gltf-transform/core';
import {
  EXTTextureWebP,
  KHRONOS_EXTENSIONS,
} from '@gltf-transform/extensions';
import { dedup, prune, quantize, simplify, weld } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import {
  appendImageTexture,
  appendTextureDef,
  bytesEqual,
  getImageBytes,
  parseGlb,
  buildGlb,
  textureImageIndex,
} from './glb';
import { transformTexture } from './textures';
import { extractVrmData, hasVrmExtension, injectVrmData, remapVrmData } from './vrmPreserve';

export type TextureFormat = 'keep' | 'webp';
export type TextureSize = 4096 | 2048 | 1024 | 512;
export type PresetName = 'light' | 'balanced' | 'aggressive' | 'custom';

export interface OptimizeSettings {
  compressTextures: boolean;
  resizeMax: TextureSize;
  format: TextureFormat;
  quality: number;
  simplify: boolean;
  simplifyRatio: number;
  weld: boolean;
  dedup: boolean;
  prune: boolean;
  quantize: boolean;
}

export const DEFAULT_SETTINGS: OptimizeSettings = {
  compressTextures: true,
  resizeMax: 2048,
  format: 'webp',
  quality: 0.82,
  simplify: true,
  simplifyRatio: 0.85,
  weld: true,
  dedup: true,
  prune: true,
  quantize: true,
};

export const PRESETS: Record<Exclude<PresetName, 'custom'>, OptimizeSettings> = {
  light: {
    compressTextures: true,
    resizeMax: 4096,
    format: 'keep',
    quality: 0.9,
    simplify: false,
    simplifyRatio: 1,
    weld: false,
    dedup: false,
    prune: false,
    quantize: false,
  },
  balanced: {
    compressTextures: true,
    resizeMax: 2048,
    format: 'webp',
    quality: 0.85,
    simplify: true,
    simplifyRatio: 0.85,
    weld: true,
    dedup: true,
    prune: true,
    quantize: true,
  },
  aggressive: {
    compressTextures: true,
    resizeMax: 1024,
    format: 'webp',
    quality: 0.72,
    simplify: true,
    simplifyRatio: 0.5,
    weld: true,
    dedup: true,
    prune: true,
    quantize: true,
  },
};

export interface TextureReport {
  index: number;
  name: string;
  mimeType: string;
  bytes: number;
  width: number | null;
  height: number | null;
}

export interface VrmAnalysis {
  fileSize: number;
  isVrm: boolean;
  vrmVersion: string | null;
  vertexCount: number;
  triangleCount: number;
  meshCount: number;
  primitiveCount: number;
  materialCount: number;
  textureCount: number;
  textures: TextureReport[];
  boneCount: number;
  morphTargetCount: number;
  expressionCount: number;
  geometryBytes: number;
  imageBytes: number;
  glbVersion: number;
}

export interface OptimizeResult {
  bytes: Uint8Array;
  before: VrmAnalysis;
  after: VrmAnalysis;
  warnings: string[];
  textureSummary: string;
}

export type OptimizeStepId = 'read' | 'textures' | 'simplify' | 'cleanup' | 'write' | 'vrm';

export interface OptimizeProgress {
  step: OptimizeStepId;
  detail: string;
  value?: number;
  total?: number;
}

const SILENCED = /VRM|WEBP|EXT_texture_webp/i;

function createLogger(): Logger {
  const logger = new Logger(Logger.Verbosity.WARN);
  const warn = logger.warn.bind(logger);
  logger.warn = (message: string) => {
    if (!SILENCED.test(message)) warn(message);
  };
  return logger;
}

function createIO(): WebIO {
  const io = new WebIO();
  io.registerExtensions([...KHRONOS_EXTENSIONS, EXTTextureWebP]);
  io.setLogger(createLogger());
  return io;
}

function countMorphTargets(doc: Document): number {
  let count = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) count += primitive.listTargets().length;
  }
  return count;
}

function countTriangles(doc: Document): number {
  let triangles = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const mode = primitive.getMode();
      if (mode !== 4) continue; // TRIANGLES only
      const indices = primitive.getIndices();
      const position = primitive.getAttribute('POSITION');
      const count = indices?.getCount() ?? position?.getCount() ?? 0;
      triangles += Math.floor(count / 3);
    }
  }
  return triangles;
}

export async function analyzeGlb(input: Uint8Array): Promise<VrmAnalysis> {
  const raw = parseGlb(input);
  const vrm = extractVrmData(raw.json);
  const io = createIO();
  const doc = await io.readBinary(input);
  const root = doc.getRoot();

  let vertexCount = 0;
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      vertexCount += primitive.getAttribute('POSITION')?.getCount() ?? 0;
    }
  }

  const joints = new Set<Node>();
  for (const skin of root.listSkins()) {
    for (const joint of skin.listJoints()) joints.add(joint);
  }

  const textures: TextureReport[] = [];
  let imageBytes = 0;
  for (let index = 0; index < root.listTextures().length; index++) {
    const texture = root.listTextures()[index];
    const image = texture.getImage();
    const mimeType = texture.getMimeType() || raw.json.images?.[index]?.mimeType || 'image/png';
    imageBytes += image?.byteLength ?? 0;
    let width: number | null = null;
    let height: number | null = null;
    if (image) {
      try {
        const bitmap = await createImageBitmap(new Blob([image.slice().buffer as ArrayBuffer], { type: mimeType }));
        width = bitmap.width;
        height = bitmap.height;
        bitmap.close();
      } catch {
        width = null;
        height = null;
      }
    }
    textures.push({
      index,
      name: texture.getName() || `Texture ${index}`,
      mimeType,
      bytes: image?.byteLength ?? 0,
      width,
      height,
    });
  }

  let primitiveCount = 0;
  for (const mesh of root.listMeshes()) primitiveCount += mesh.listPrimitives().length;

  let humanoidBoneCount = 0;
  if (vrm.ext && vrm.extName) {
    const humanoid = (vrm.ext as { humanoid?: { humanBones?: unknown } }).humanoid;
    const bones = humanoid?.humanBones;
    humanoidBoneCount = Array.isArray(bones)
      ? bones.length
      : bones && typeof bones === 'object'
        ? Object.keys(bones).length
        : 0;
  }

  return {
    fileSize: input.byteLength,
    isVrm: Boolean(vrm.extName),
    vrmVersion: vrm.vrmVersion,
    vertexCount,
    triangleCount: countTriangles(doc),
    meshCount: root.listMeshes().length,
    primitiveCount,
    materialCount: root.listMaterials().length,
    textureCount: root.listTextures().length,
    textures,
    boneCount: Math.max(joints.size, humanoidBoneCount),
    morphTargetCount: countMorphTargets(doc),
    expressionCount: vrm.expressionCount,
    geometryBytes: Math.max(0, raw.bin.byteLength - imageBytes),
    imageBytes,
    glbVersion: 2,
  };
}

export interface SizeEstimate {
  totalBytes: number;
  textureBytes: number;
  geometryBytes: number;
  textureNotes: string[];
}

export function estimateOutputSize(analysis: VrmAnalysis, settings: OptimizeSettings): SizeEstimate {
  let textureBytes = 0;
  let geometryBytes = analysis.geometryBytes;
  const textureNotes: string[] = [];

  if (settings.compressTextures) {
    for (const texture of analysis.textures) {
      let factor = 1;
      if (texture.width && texture.height && settings.resizeMax > 0) {
        const longest = Math.max(texture.width, texture.height);
        if (longest > settings.resizeMax) {
          factor *= (settings.resizeMax / longest) ** 2;
        }
      }
      if (settings.format === 'webp' && texture.mimeType !== 'image/webp') {
        factor *= 0.32;
      } else if (settings.format === 'webp') {
        factor *= 0.92;
      }
      textureBytes += texture.bytes * Math.max(0.04, factor);
    }
    textureNotes.push('Texture size is scaled by pixel area after resize.');
    if (settings.format === 'webp') textureNotes.push('WebP is lossy at the selected quality.');
  } else {
    textureBytes = analysis.imageBytes;
    textureNotes.push('Textures are copied unchanged.');
  }

  const simplifyScale = settings.simplify ? Math.max(0.15, Math.min(1, settings.simplifyRatio)) : 1;
  if (settings.simplify) geometryBytes *= simplifyScale;
  if (settings.weld) geometryBytes *= 0.97;
  if (settings.dedup) geometryBytes *= 0.97;
  if (settings.quantize) geometryBytes *= 0.62;

  const overhead = 4096;
  return {
    totalBytes: Math.round(textureBytes + geometryBytes + overhead),
    textureBytes: Math.round(textureBytes),
    geometryBytes: Math.round(geometryBytes),
    textureNotes,
  };
}

function pruneUnused(doc: Document, protectedTextures: Set<Texture>): number {
  const root = doc.getRoot();
  let removed = 0;
  for (const material of [...root.listMaterials()]) {
    const inUse = material.listParents().some((parent) => parent.propertyType === PropertyType.PRIMITIVE);
    if (!inUse) {
      material.dispose();
      removed += 1;
    }
  }

  // In glTF-Transform v4 a material texture is a direct child of Material, so
  // after removing unused materials any texture with a Material parent is used.
  for (const texture of [...root.listTextures()]) {
    if (protectedTextures.has(texture)) continue;
    const inUse = texture.listParents().some((parent) => parent.propertyType === PropertyType.MATERIAL);
    if (inUse) continue;
    texture.dispose();
    removed += 1;
  }
  return removed;
}

export async function optimizeVrm(
  input: Uint8Array,
  settings: OptimizeSettings,
  onProgress: (event: OptimizeProgress) => void,
): Promise<OptimizeResult> {
  onProgress({ step: 'read', detail: 'Reading GLB container and VRM extension' });
  const raw = parseGlb(input);
  const vrm = extractVrmData(raw.json);
  const isVrmInput = hasVrmExtension(raw.json) && Boolean(vrm.extName);

  const io = createIO();
  const doc = await io.readBinary(input);
  const root = doc.getRoot();

  const before = await analyzeGlb(input);

  // Capture index -> object maps before any transform can renumber things.
  const oldNodes = raw.json.nodes ?? [];
  const oldMaterials = raw.json.materials ?? [];
  const nodeObjects = root.listNodes();
  const materialObjects = root.listMaterials();
  const nodeRefs = oldNodes.map((_, index) => nodeObjects[index] ?? null);
  const materialRefs = oldMaterials.map((_, index) => materialObjects[index] ?? null);

  // Resolve the textures used by VRM metadata through image bytes, not through
  // the glTF texture array (glTF-Transform indexes images, not textures).
  const vrmImageBytes = new Map<number, Uint8Array | null>();
  for (const textureIndex of vrm.textureIndices) {
    const def = raw.json.textures?.[textureIndex];
    if (!def || typeof def.source !== 'number') {
      vrmImageBytes.set(textureIndex, null);
      continue;
    }
    vrmImageBytes.set(textureIndex, getImageBytes(raw, def.source));
  }

  const docTextures = root.listTextures();
  const vrmDocTextures = new Map<number, Texture | null>();
  for (const [textureIndex, bytes] of vrmImageBytes) {
    if (!bytes) {
      vrmDocTextures.set(textureIndex, null);
      continue;
    }
    let found: Texture | null = null;
    for (const candidate of docTextures) {
      const image = candidate.getImage();
      if (image && bytesEqual(image, bytes)) {
        found = candidate;
        break;
      }
    }
    vrmDocTextures.set(textureIndex, found);
  }

  const warnings: string[] = [];
  const finalImages = new Map<Texture, { bytes: Uint8Array; mimeType: string }>();
  for (const texture of docTextures) {
    const image = texture.getImage();
    if (image) finalImages.set(texture, { bytes: image, mimeType: texture.getMimeType() || 'image/png' });
  }

  // ---- Textures ----
  if (settings.compressTextures) {
    const textures = [...docTextures].filter((texture) => texture.getImage());
    let converted = 0;
    let resizedCount = 0;
    let index = 0;
    for (const texture of textures) {
      index += 1;
      onProgress({
        step: 'textures',
        detail: texture.getName() ? `Texture: ${texture.getName()}` : `Texture ${index}`,
        value: index - 1,
        total: textures.length,
      });
      const source = finalImages.get(texture);
      if (!source) continue;
      const label = texture.getName() || `texture ${index}`;
      try {
        const result = await transformTexture(source.bytes, source.mimeType, {
          maxSize: settings.resizeMax,
          format: settings.format,
          quality: settings.quality,
        });
        if (result.resized) resizedCount += 1;
        if (result.converted) converted += 1;
        texture.setImage(result.bytes);
        texture.setMimeType(result.mimeType);
        finalImages.set(texture, { bytes: result.bytes, mimeType: result.mimeType });
      } catch (error) {
        throw new Error(
          `Texture "${label}" failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (textures.length > 0) {
      onProgress({ step: 'textures', detail: `${textures.length} textures processed`, value: textures.length, total: textures.length });
    }
    if (resizedCount > 0) warnings.push(`${resizedCount} texture(s) resized to fit ${settings.resizeMax}px.`);
    if (converted > 0) warnings.push(`${converted} texture(s) re-encoded as WebP (lossy).`);

    if (Array.from(finalImages.values()).some((image) => image.mimeType === 'image/webp')) {
      const hasWebp = root
        .listExtensionsUsed()
        .some((extension) => extension.extensionName === EXTTextureWebP.EXTENSION_NAME);
      if (!hasWebp) doc.createExtension(EXTTextureWebP).setRequired(true);
    }
  } else {
    onProgress({ step: 'textures', detail: 'Texture compression disabled — copied unchanged' });
  }

  // ---- Geometry ----
  if (settings.simplify && settings.simplifyRatio < 1) {
    onProgress({ step: 'simplify', detail: `Simplifying to ${Math.round(settings.simplifyRatio * 100)}% with meshoptimizer` });
    await MeshoptSimplifier.ready;
    if (!MeshoptSimplifier.supported) {
      throw new Error('The mesh simplifier is not supported in this browser. Turn simplification off.');
    }
    await doc.transform(
      simplify({
        simplifier: MeshoptSimplifier,
        ratio: settings.simplifyRatio,
        error: 0.001,
        lockBorder: false,
      }),
    );
    onProgress({ step: 'simplify', detail: 'Mesh simplification finished' });
  } else {
    onProgress({ step: 'simplify', detail: 'Mesh simplification skipped' });
  }

  onProgress({ step: 'cleanup', detail: 'Weld / dedup / prune / quantize' });
  if (settings.weld) await doc.transform(weld());
  if (settings.dedup) await doc.transform(dedup({ propertyTypes: [PropertyType.ACCESSOR] }));

  if (settings.prune) {
    const protectedTextures = new Set<Texture>();
    for (const texture of vrmDocTextures.values()) if (texture) protectedTextures.add(texture);
    const removed = pruneUnused(doc, protectedTextures);
    if (removed > 0) warnings.push(`Pruned ${removed} unused material/texture resource(s).`);
  }
  await doc.transform(prune({ propertyTypes: [PropertyType.ACCESSOR], keepAttributes: true }));
  if (settings.quantize) await doc.transform(quantize());

  const morphAfter = countMorphTargets(doc);
  if (before.morphTargetCount > 0 && morphAfter < before.morphTargetCount) {
    throw new Error(
      `Mesh simplification would remove blend shape targets (${before.morphTargetCount} in, ${morphAfter} out). ` +
        'Turn simplification off, or use a smaller reduction, then run again.',
    );
  }

  // ---- Write ----
  onProgress({ step: 'write', detail: 'Writing optimized GLB' });
  const written = await io.writeBinary(doc);
  let out = parseGlb(written);

  const nodeMap = nodeRefs.map((node) => (node ? root.listNodes().indexOf(node) : null));
  const materialMap = materialRefs.map((material) =>
    material ? root.listMaterials().indexOf(material) : null,
  );
  for (const index of isVrmInput ? vrm.nodeIndices : []) {
    if (nodeMap[index] === null || nodeMap[index] === undefined) {
      throw new Error(
        `VRM compatibility check failed: node ${index} used by the VRM rig is missing after optimization. ` +
          'Turn off Prune and try again.',
      );
    }
  }

  const textureMap = new Array<number | null>(raw.json.textures?.length ?? 0).fill(null);
  const textureByBytes: Array<{ index: number; bytes: Uint8Array }> = [];
  for (const [textureIndex, texture] of isVrmInput ? vrmDocTextures : new Map<number, Texture | null>()) {
    if (!texture) continue;
    const image = finalImages.get(texture);
    if (!image) continue;
    let match = textureByBytes.find((entry) => bytesEqual(entry.bytes, image.bytes));
    if (!match) {
      let existing = -1;
      for (let index = 0; index < (out.json.textures?.length ?? 0); index++) {
        const textureDef = out.json.textures?.[index];
        if (!textureDef) continue;
        const source = textureImageIndex(textureDef);
        if (typeof source !== 'number') continue;
        const bytes = getImageBytes(out, source);
        if (bytes && bytesEqual(bytes, image.bytes)) {
          existing = index;
          break;
        }
      }
      if (existing === -1) {
        // Reuse an image that is already in the file (MToon-only textures are
        // written as images but not as texture definitions).
        let imageIndex = -1;
        for (let index = 0; index < (out.json.images?.length ?? 0); index++) {
          const bytes = getImageBytes(out, index);
          if (bytes && bytesEqual(bytes, image.bytes)) {
            imageIndex = index;
            break;
          }
        }
        if (imageIndex >= 0) {
          const appended = appendTextureDef(out, imageIndex, image.mimeType);
          out = appended.container;
          existing = appended.textureIndex;
        } else {
          const appended = appendImageTexture(out, image.bytes, image.mimeType);
          out = appended.container;
          existing = appended.textureIndex;
        }
      }
      textureByBytes.push({ index: existing, bytes: image.bytes });
      match = { index: existing, bytes: image.bytes };
    }
    textureMap[textureIndex] = match.index;
  }

  let json = out.json;
  if (isVrmInput) {
    onProgress({ step: 'vrm', detail: 'Re-attaching VRM metadata and MToon settings' });
    const remapped = remapVrmData(vrm, { nodes: nodeMap, materials: materialMap, textures: textureMap });
    if (!remapped) throw new Error('The VRM extension block could not be preserved.');
    json = injectVrmData(out.json, remapped);
  } else {
    onProgress({ step: 'vrm', detail: 'Plain glTF: no VRM extension to restore' });
    warnings.push('Input is a plain GLB. VRM humanoid, expression and spring bone data are not present.');
  }

  if (Array.from(finalImages.values()).some((image) => image.mimeType === 'image/webp')) {
    const used = new Set<string>(Array.isArray(json.extensionsUsed) ? (json.extensionsUsed as string[]) : []);
    used.add(EXTTextureWebP.EXTENSION_NAME);
    const required = new Set<string>(
      Array.isArray(json.extensionsRequired) ? (json.extensionsRequired as string[]) : [],
    );
    required.add(EXTTextureWebP.EXTENSION_NAME);
    json = { ...json, extensionsUsed: Array.from(used), extensionsRequired: Array.from(required) };
  }

  const resultBytes = buildGlb(json, out.bin);
  const after = await analyzeGlb(resultBytes);
  if (isVrmInput && !after.isVrm) throw new Error('The optimized file lost its VRM extension. The download was blocked.');

  const textureSummary = settings.compressTextures
    ? `${before.textureCount} textures processed (max ${settings.resizeMax}px, ${settings.format === 'webp' ? 'WebP' : 'original format'})`
    : 'Textures copied unchanged';

  return { bytes: resultBytes, before, after, warnings, textureSummary };
}
