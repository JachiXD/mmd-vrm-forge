/* Shared types, structure analysis and settings for GLB geometry optimization.
 *
 * This module is imported by the page and by the geometry worker, so it must
 * stay free of DOM and React code.
 *
 * The analysis reads only the glTF JSON. It never decodes a mesh, so it is
 * fast even for very large files, and it shows what really fills the binary
 * chunk instead of assuming that all non-texture data is geometry. */

import type { GlbJsonInfo } from './glbStream';

export type SimplifyMode = 'none' | 'light' | 'medium' | 'heavy' | 'custom';
export type GeometryCompression = 'none' | 'draco' | 'meshopt';
export type StrengthName = 'light' | 'balanced' | 'maximum' | 'custom';

export interface GeometrySettings {
  strength: StrengthName;
  simplify: SimplifyMode;
  /** Percentage of triangles to remove, used by the custom mode. 0–95. */
  customReduction: number;
  compression: GeometryCompression;
  positionBits: number;
  normalBits: number;
  uvBits: number;
  removeUnusedAttributes: boolean;
  removeRedundant: boolean;
  mergeVertices: boolean;
  optimizeIndices: boolean;
  removeUnusedData: boolean;
  optimizeAlignment: boolean;
}

export const GEOMETRY_PRESETS: Record<Exclude<StrengthName, 'custom'>, GeometrySettings> = {
  light: {
    strength: 'light',
    simplify: 'none',
    customReduction: 25,
    compression: 'none',
    positionBits: 16,
    normalBits: 12,
    uvBits: 12,
    removeUnusedAttributes: true,
    removeRedundant: true,
    mergeVertices: true,
    optimizeIndices: true,
    removeUnusedData: true,
    optimizeAlignment: true,
  },
  balanced: {
    strength: 'balanced',
    simplify: 'light',
    customReduction: 25,
    compression: 'meshopt',
    positionBits: 14,
    normalBits: 10,
    uvBits: 12,
    removeUnusedAttributes: true,
    removeRedundant: true,
    mergeVertices: true,
    optimizeIndices: true,
    removeUnusedData: true,
    optimizeAlignment: true,
  },
  maximum: {
    strength: 'maximum',
    simplify: 'medium',
    customReduction: 50,
    compression: 'draco',
    positionBits: 12,
    normalBits: 10,
    uvBits: 10,
    removeUnusedAttributes: true,
    removeRedundant: true,
    mergeVertices: true,
    optimizeIndices: true,
    removeUnusedData: true,
    optimizeAlignment: true,
  },
};

export const STRENGTH_LABELS: Record<StrengthName, string> = {
  light: 'Light',
  balanced: 'Balanced',
  maximum: 'Maximum',
  custom: 'Custom',
};

export const SIMPLIFY_OPTIONS: Array<{ value: SimplifyMode; label: string; ratio: number | null }> = [
  { value: 'none', label: 'Disabled', ratio: 0 },
  { value: 'light', label: 'Reduce by 25%', ratio: 0.25 },
  { value: 'medium', label: 'Reduce by 50%', ratio: 0.5 },
  { value: 'heavy', label: 'Reduce by 75%', ratio: 0.75 },
  { value: 'custom', label: 'Custom reduction', ratio: null },
];

export function simplifyRatio(settings: GeometrySettings): number {
  if (settings.simplify === 'none') return 0;
  if (settings.simplify === 'custom') return Math.max(0, Math.min(95, settings.customReduction)) / 100;
  const option = SIMPLIFY_OPTIONS.find((entry) => entry.value === settings.simplify);
  return option?.ratio ?? 0;
}

/** Bits of precision per component, used to estimate the geometry size. */
function componentBytesForBits(bits: number): number {
  return bits <= 8 ? 1 : 2;
}

export type BreakdownKey =
  | 'textures'
  | 'positions'
  | 'normals'
  | 'uvs'
  | 'colors'
  | 'skin'
  | 'morphs'
  | 'animation'
  | 'indices'
  | 'other';

export const BREAKDOWN_LABELS: Record<BreakdownKey, string> = {
  textures: 'Texture data',
  positions: 'Vertex positions',
  normals: 'Vertex normals',
  uvs: 'UV coordinates',
  colors: 'Vertex colors',
  skin: 'Bone weights and joints',
  morphs: 'Morph targets',
  animation: 'Animation data',
  indices: 'Index buffers',
  other: 'Other binary data',
};

export interface Breakdown {
  textures: number;
  positions: number;
  normals: number;
  uvs: number;
  colors: number;
  skin: number;
  morphs: number;
  animation: number;
  indices: number;
  other: number;
}

export interface GeometryAnalysis {
  fileSize: number;
  binBytes: number;
  jsonBytes: number;
  breakdown: Breakdown;
  categories: Array<{ key: BreakdownKey; label: string; bytes: number; percent: number }>;
  geometryBytes: number;
  vertexCount: number;
  triangleCount: number;
  meshCount: number;
  primitiveCount: number;
  materialCount: number;
  textureCount: number;
  imageCount: number;
  animationCount: number;
  skinCount: number;
  boneCount: number;
  morphTargetCount: number;
  morphMeshCount: number;
  attributeCount: number;
  extensions: string[];
  unknownExtensions: string[];
  generator: string | null;
  warnings: string[];
  hasDraco: boolean;
  hasMeshopt: boolean;
}

const COMPONENT_BYTES: Record<number, number> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
};

const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

interface JsonAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType?: number;
  count?: number;
  type?: string;
}

interface JsonPrimitive {
  attributes?: Record<string, number>;
  indices?: number;
  targets?: Array<Record<string, number>>;
  mode?: number;
}

const KNOWN_EXTENSIONS = new Set<string>([
  'KHR_draco_mesh_compression',
  'EXT_meshopt_compression',
  'KHR_mesh_quantization',
  'KHR_texture_transform',
  'KHR_texture_basisu',
  'EXT_texture_webp',
  'KHR_materials_unlit',
  'KHR_materials_emissive_strength',
  'KHR_materials_clearcoat',
  'KHR_materials_sheen',
  'KHR_materials_transmission',
  'KHR_materials_ior',
  'KHR_materials_specular',
  'KHR_materials_volume',
  'KHR_materials_iridescence',
  'KHR_materials_anisotropy',
  'KHR_materials_dispersion',
  'KHR_lights_punctual',
  'KHR_materials_variants',
  'KHR_animation_pointer',
  'EXT_mesh_gpu_instancing',
  'EXT_texture_filter_anisotropic',
  'VRM',
  'VRMC_vrm',
  'VRMC_materials_mtoon',
  'VRMC_springBone',
  'VRMC_node_constraint',
  'VRMC_vrm_animation',
]);

function accessorBytes(accessor: JsonAccessor | undefined): number {
  if (!accessor) return 0;
  const component = COMPONENT_BYTES[accessor.componentType ?? 5126] ?? 4;
  const components = TYPE_COMPONENTS[accessor.type ?? 'SCALAR'] ?? 1;
  const count = accessor.count ?? 0;
  return count * components * component;
}

/** Sums binary bytes by semantic. Each accessor is counted only once. */
export function analyzeGeometryJson(
  json: GlbJsonInfo['json'],
  fileSize: number,
  binBytes: number,
): GeometryAnalysis {
  const accessors = (json.accessors ?? []) as JsonAccessor[];
  const bufferViews = (json.bufferViews ?? []) as Array<{ byteLength?: number }>;
  const counts: Breakdown = {
    textures: 0,
    positions: 0,
    normals: 0,
    uvs: 0,
    colors: 0,
    skin: 0,
    morphs: 0,
    animation: 0,
    indices: 0,
    other: 0,
  };
  const usage = new Map<number, BreakdownKey>();
  const warnings: string[] = [];

  const take = (index: number | undefined, key: BreakdownKey) => {
    if (typeof index !== 'number' || index < 0 || index >= accessors.length) return;
    if (usage.has(index)) return;
    usage.set(index, key);
  };

  let vertexCount = 0;
  let triangleCount = 0;
  let primitiveCount = 0;
  let morphTargetCount = 0;
  let morphMeshCount = 0;
  let attributeCount = 0;

  for (const mesh of json.meshes ?? []) {
    let meshHasMorphs = false;
    for (const primitive of (mesh.primitives ?? []) as JsonPrimitive[]) {
      primitiveCount += 1;
      const attributes = primitive.attributes ?? {};
      const semantics = Object.keys(attributes);
      attributeCount += semantics.length;
      for (const semantic of semantics) {
        const key: BreakdownKey = semantic === 'POSITION'
          ? 'positions'
          : semantic === 'NORMAL'
            ? 'normals'
            : semantic.startsWith('TEXCOORD')
              ? 'uvs'
              : semantic.startsWith('COLOR')
                ? 'colors'
                : semantic.startsWith('WEIGHTS') || semantic.startsWith('JOINTS')
                  ? 'skin'
                  : 'other';
        take(attributes[semantic], key);
      }
      if (typeof attributes.POSITION === 'number') {
        vertexCount += accessors[attributes.POSITION]?.count ?? 0;
      }
      const indexCount = typeof primitive.indices === 'number'
        ? accessors[primitive.indices]?.count ?? 0
        : typeof attributes.POSITION === 'number'
          ? accessors[attributes.POSITION]?.count ?? 0
          : 0;
      if ((primitive.mode ?? 4) === 4) triangleCount += Math.floor(indexCount / 3);
      take(primitive.indices, 'indices');
      for (const target of primitive.targets ?? []) {
        meshHasMorphs = true;
        morphTargetCount += 1;
        for (const index of Object.values(target)) take(index, 'morphs');
      }
    }
    if (meshHasMorphs) morphMeshCount += 1;
  }

  for (const animation of json.animations ?? []) {
    for (const sampler of (animation as { samplers?: Array<{ input?: number; output?: number }> }).samplers ?? []) {
      take(sampler.input, 'animation');
      take(sampler.output, 'animation');
    }
  }

  const bones = new Set<number>();
  for (const skin of (json.skins ?? []) as Array<{ joints?: number[]; inverseBindMatrices?: number }>) {
    take(skin.inverseBindMatrices, 'skin');
    for (const joint of skin.joints ?? []) bones.add(joint);
  }

  // Compressed buffer views are smaller than the sum of their accessors.
  // Cap every accessor at the bytes that the view really stores, so the table
  // adds up to the real binary size for meshopt and draco files.
  const logicalPerView = new Map<number, number>();
  for (const index of usage.keys()) {
    const accessor = accessors[index];
    if (typeof accessor?.bufferView !== 'number') continue;
    logicalPerView.set(
      accessor.bufferView,
      (logicalPerView.get(accessor.bufferView) ?? 0) + accessorBytes(accessor),
    );
  }
  for (const [index, key] of usage) {
    const accessor = accessors[index];
    let size = accessorBytes(accessor);
    if (typeof accessor?.bufferView === 'number') {
      const logical = logicalPerView.get(accessor.bufferView) ?? size;
      const available = bufferViews[accessor.bufferView]?.byteLength ?? size;
      if (logical > available && logical > 0) size = (size * available) / logical;
    }
    counts[key] += size;
  }

  const images = (json.images ?? []) as Array<{ bufferView?: number }>;
  for (const image of images) {
    if (typeof image.bufferView !== 'number') continue;
    const view = bufferViews[image.bufferView];
    counts.textures += view?.byteLength ?? 0;
  }

  // Bytes that belong to no accessor or image (padding, orphaned buffer views,
  // plugin data, compressed payloads). This is why "other data" is measured.
  let known = 0;
  for (const value of Object.values(counts)) known += value;
  counts.other = Math.max(0, binBytes - known);

  const extensions = Array.isArray(json.extensionsUsed)
    ? json.extensionsUsed.filter((name): name is string => typeof name === 'string')
    : [];
  const unknownExtensions = extensions.filter(
    (name) => !KNOWN_EXTENSIONS.has(name) && !/^KHR_|^EXT_|^VRM/.test(name),
  );

  const geometryBytes = Math.max(0, binBytes - counts.textures);
  const total = Math.max(1, binBytes + Math.max(0, fileSize - binBytes));

  const categories = (Object.keys(counts) as BreakdownKey[])
    .map((key) => ({
      key,
      label: BREAKDOWN_LABELS[key],
      bytes: counts[key],
      percent: (counts[key] / total) * 100,
    }))
    .sort((a, b) => b.bytes - a.bytes);

  const jsonBytes = Math.max(0, fileSize - binBytes);
  if (counts.other > geometryBytes * 0.35) {
    warnings.push(
      `${formatPercent((counts.other / total) * 100)} of this file is binary data that is not textures or known vertex attributes. Geometry compression will not remove it.`,
    );
  }
  if (accessors.length > 0 && usage.size < accessors.length) {
    warnings.push(`${accessors.length - usage.size} accessor(s) are not used by a mesh, skin or animation. "Remove unused data" deletes them.`);
  }
  if (morphTargetCount > 0) {
    warnings.push(
      `${morphTargetCount} morph target(s) on ${morphMeshCount} mesh(es). These are facial expressions and blend shapes. Simplification is skipped on those meshes.`,
    );
  }
  if (extensions.includes('KHR_draco_mesh_compression')) {
    warnings.push('This file already uses Draco compression. Geometry tools cannot read it directly; optimize the original model instead.');
  }
  if (unknownExtensions.length > 0) {
    warnings.push(`Unrecognised extension(s): ${unknownExtensions.join(', ')}. They are listed in the result if they cannot be kept.`);
  }

  return {
    fileSize,
    binBytes,
    jsonBytes,
    breakdown: counts,
    categories,
    geometryBytes,
    vertexCount,
    triangleCount,
    meshCount: json.meshes?.length ?? 0,
    primitiveCount,
    materialCount: json.materials?.length ?? 0,
    textureCount: json.textures?.length ?? 0,
    imageCount: images.length,
    animationCount: json.animations?.length ?? 0,
    skinCount: json.skins?.length ?? 0,
    boneCount: bones.size,
    morphTargetCount,
    morphMeshCount,
    attributeCount,
    extensions,
    unknownExtensions,
    generator: json.asset?.generator ?? null,
    warnings,
    hasDraco: extensions.includes('KHR_draco_mesh_compression'),
    hasMeshopt: extensions.includes('EXT_meshopt_compression'),
  };
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '0%';
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

/**
 * Picks settings that target the largest category. It keeps morph targets and
 * skins safe, and never recommends Draco for files that already use it.
 */
export function recommendSettings(analysis: GeometryAnalysis): { settings: GeometrySettings; reason: string } {
  const base = { ...GEOMETRY_PRESETS.balanced };
  const { breakdown, geometryBytes } = analysis;
  const morphShare = geometryBytes > 0 ? breakdown.morphs / geometryBytes : 0;
  const animationShare = geometryBytes > 0 ? breakdown.animation / geometryBytes : 0;
  const vertexShare = geometryBytes > 0
    ? (breakdown.positions + breakdown.normals + breakdown.uvs + breakdown.colors + breakdown.skin + breakdown.indices) / geometryBytes
    : 0;
  const otherShare = analysis.fileSize > 0 ? breakdown.other / analysis.fileSize : 0;
  const textureShare = analysis.fileSize > 0 ? breakdown.textures / analysis.fileSize : 0;

  const settings: GeometrySettings = { ...base, strength: 'balanced' };

  if (analysis.morphTargetCount > 40 || morphShare > 0.15) {
    settings.simplify = 'none';
    settings.compression = 'meshopt';
    settings.positionBits = 14;
    settings.normalBits = 10;
    settings.uvBits = 12;
    return {
      settings,
      reason:
        'Many morph targets (facial expressions) fill this file. Meshopt keeps morph targets and skinning intact, so no mesh is simplified.',
    };
  }

  if (otherShare > 0.35 && otherShare > textureShare) {
    settings.simplify = 'none';
    settings.compression = 'none';
    return {
      settings,
      reason:
        'Most of the file is "other" binary data, not meshes or textures. Geometry compression cannot remove it. Cleanup options are enabled, and no mesh is simplified.',
    };
  }

  if (textureShare > 0.5) {
    settings.simplify = 'none';
    settings.compression = 'meshopt';
    settings.positionBits = 16;
    settings.normalBits = 12;
    settings.uvBits = 12;
    return {
      settings,
      reason:
        'Textures are the largest part of this file. Use the Texture optimization section for the big saving. These geometry settings are conservative.',
    };
  }

  if (animationShare > 0.25) {
    settings.simplify = 'light';
    settings.compression = 'meshopt';
    settings.positionBits = 14;
    settings.normalBits = 10;
    settings.uvBits = 12;
    return {
      settings,
      reason:
        'Animation data is large. Meshopt compresses animation buffers without resampling keyframes, and keeps skinning exact.',
    };
  }

  if (vertexShare > 0.6 && analysis.vertexCount > 20000) {
    settings.simplify = 'light';
    settings.compression = 'meshopt';
    return {
      settings,
      reason:
        'Vertex attributes and indices are the largest part. A 25% reduction plus meshopt gives a large saving with a small visual change.',
    };
  }

  settings.simplify = 'light';
  settings.compression = 'meshopt';
  return {
    settings,
    reason: 'Balanced settings: meshopt, 14-bit positions, 25% reduction, and all safety-preserving cleanup options.',
  };
}

export type GeometryQuality = 'none' | 'very low' | 'low' | 'medium' | 'high';

export interface GeometryEstimate {
  geometryBytes: number;
  totalBytes: number;
  vertexCount: number;
  triangleCount: number;
  quality: GeometryQuality;
  qualityNote: string;
}

/** Approximate size of the geometry part after optimization. */
export function estimateGeometry(analysis: GeometryAnalysis, settings: GeometrySettings): GeometryEstimate {
  // If every mesh has morph targets, the pipeline will not simplify anything.
  const simplificationWorks = !(analysis.meshCount > 0 && analysis.morphMeshCount === analysis.meshCount);
  const ratio = simplificationWorks ? simplifyRatio(settings) : 0;
  const keep = 1 - ratio;
  let bytes = 0;

  const quantized = settings.compression !== 'draco';
  const posBytes = componentBytesForBits(settings.positionBits) * 3;
  const normalBytes = componentBytesForBits(settings.normalBits) * 3;
  const uvBytes = componentBytesForBits(settings.uvBits) * 2;

  bytes += analysis.breakdown.positions * keep * (quantized ? (posBytes / 12) * 0.95 : 0.28 * 0.5);
  bytes += analysis.breakdown.normals * keep * (quantized ? (normalBytes / 12) * 0.9 : 0.2 * 0.5);
  bytes += analysis.breakdown.uvs * keep * (quantized ? (uvBytes / 8) * 0.9 : 0.2 * 0.5);
  bytes += analysis.breakdown.colors * keep * 0.5;
  bytes += analysis.breakdown.skin * keep * 0.9;
  bytes += analysis.breakdown.morphs * keep * 0.6;
  bytes += analysis.breakdown.animation * (settings.compression === 'meshopt' ? 0.55 : 1);
  bytes += analysis.breakdown.indices * keep * (settings.compression === 'draco' ? 0.15 : settings.compression === 'meshopt' ? 0.4 : 0.9);
  bytes += analysis.breakdown.other;

  if (settings.compression === 'meshopt' && settings.removeRedundant) bytes *= 0.97;
  if (settings.mergeVertices) bytes *= 0.985;

  const geometryBytes = Math.max(0, Math.round(bytes));
  const totalBytes = Math.max(0, analysis.jsonBytes + analysis.breakdown.textures + geometryBytes);

  const worstBits = Math.min(settings.positionBits, settings.normalBits, settings.uvBits);
  const compressed = settings.compression !== 'none';
  const quality: GeometryQuality =
    !compressed && ratio === 0 && worstBits >= 14
      ? 'none'
      : ratio >= 0.5 || worstBits <= 8
        ? 'high'
        : ratio >= 0.25 || worstBits <= 10
          ? 'medium'
          : 'low';

  const notes: string[] = [];
  if (ratio > 0) notes.push(`removes ${Math.round(ratio * 100)}% of triangles`);
  if (settings.compression !== 'none') notes.push(`${settings.compression === 'draco' ? 'Draco' : 'Meshopt'} compression`);
  if (settings.positionBits < 16) notes.push(`${settings.positionBits}-bit positions`);
  if (settings.normalBits < 12) notes.push(`${settings.normalBits}-bit normals`);
  if (notes.length === 0) notes.push('lossless cleanup only');

  return {
    geometryBytes,
    totalBytes,
    vertexCount: Math.round(analysis.vertexCount * keep),
    triangleCount: Math.round(analysis.triangleCount * keep),
    quality,
    qualityNote: notes.join(', '),
  };
}
