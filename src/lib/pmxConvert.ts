import * as THREE from 'three';
import { MMDLoader } from 'three/examples/jsm/loaders/MMDLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { PmxInfo } from './pmx';
import { parseGlb } from './glb';

const RESOURCE_PREFIX = 'pmx-resource/';
const PLACEHOLDER =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export interface BuildProgress {
  loaded: number;
  total: number;
  detail: string;
}

export interface BuildModelOptions {
  buffer: ArrayBuffer;
  filename: string;
  info: PmxInfo;
  /** PMX texture path -> uploaded file */
  pathToFile: Map<string, File>;
  onProgress?: (progress: BuildProgress) => void;
}

export interface BuildModelResult {
  root: THREE.Object3D;
  mesh: THREE.SkinnedMesh;
  materials: THREE.Material[];
  textureCount: number;
  dispose: () => void;
}

interface MmdMaterial extends THREE.Material {
  map?: THREE.Texture | null;
  color?: THREE.Color;
  emissive?: THREE.Color;
  matcap?: THREE.Texture | null;
  gradientMap?: THREE.Texture | null;
  fog?: boolean;
}

function isTga(fileName: string): boolean {
  return /\.tga$/i.test(fileName);
}

function waitForTextures(manager: THREE.LoadingManager, timeoutMs = 120000): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending = 0;
    let started = false;
    const startedAt = performance.now();

    const previousStart = manager.onStart;
    const previousLoad = manager.onLoad;
    const previousError = manager.onError;

    manager.onStart = (url, loaded, total) => {
      started = true;
      pending += 1;
      previousStart?.(url, loaded, total);
    };
    manager.onError = (url) => {
      previousError?.(url);
      const clean = decodeURIComponent(url).replace(RESOURCE_PREFIX, '');
      reject(new Error(`Texture failed to load: "${clean}". The file could not be decoded.`));
    };

    const finish = () => {
      manager.onStart = previousStart;
      manager.onLoad = previousLoad;
      manager.onError = previousError;
      resolve();
    };

    const check = () => {
      if ((started && pending <= 0) || performance.now() - startedAt > timeoutMs) {
        if (performance.now() - startedAt > timeoutMs) {
          reject(new Error('Timed out while waiting for textures to decode.'));
        } else {
          finish();
        }
        return;
      }
      setTimeout(check, 30);
    };

    manager.onLoad = () => {
      pending = 0;
      previousLoad?.();
      // Give three's ImageLoader callbacks one tick before resolving.
      setTimeout(check, 0);
    };
    setTimeout(check, 0);

    const originalOnProgress = manager.onProgress;
    manager.onProgress = (url, loaded, total) => {
      pending = Math.max(0, total - loaded);
      originalOnProgress?.(url, loaded, total);
    };
  });
}

export async function buildPmxModel(options: BuildModelOptions): Promise<BuildModelResult> {
  const { buffer, filename, pathToFile, onProgress } = options;
  const objectUrls: string[] = [];

  const manager = new THREE.LoadingManager();
  const urlByPath = new Map<string, string>();
  for (const [path, file] of pathToFile) {
    if (isTga(file.name)) continue;
    const url = URL.createObjectURL(file);
    objectUrls.push(url);
    urlByPath.set(path, url);
  }

  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url;
    if (!url.startsWith(RESOURCE_PREFIX)) return url;
    const rel = url.slice(RESOURCE_PREFIX.length).replace(/\\/g, '/');
    const mapped = urlByPath.get(rel) ?? urlByPath.get(decodeURIComponent(rel));
    return mapped ?? PLACEHOLDER;
  });
  manager.onProgress = (url, loaded, total) => {
    const rel = decodeURIComponent(url).replace(RESOURCE_PREFIX, '');
    onProgress?.({
      loaded,
      total,
      detail: rel.startsWith('data:') ? `Default toon ${loaded}/${total}` : `${rel} (${loaded}/${total})`,
    });
  };
  manager.onError = (url) => {
    onProgress?.({
      loaded: 0,
      total: 0,
      detail: `Texture failed: ${decodeURIComponent(url).replace(RESOURCE_PREFIX, '')}`,
    });
  };

  const loader = new MMDLoader(manager);
  loader.setResourcePath(RESOURCE_PREFIX);

  const blobUrl = URL.createObjectURL(new Blob([buffer], { type: 'application/octet-stream' }));
  objectUrls.push(blobUrl);

  const textureWait = waitForTextures(manager);

  const object = await new Promise<THREE.Object3D>((resolve, reject) => {
    loader.load(
      blobUrl,
      (result) => resolve(result as THREE.Object3D),
      (event) => {
        if (event.lengthComputable) {
          onProgress?.({
            loaded: event.loaded,
            total: event.total,
            detail: `Reading ${filename}`,
          });
        }
      },
      (error) => {
        const detail = error instanceof Error ? error.message : String(error);
        reject(new Error(`Could not load "${filename}" with three.js MMDLoader: ${detail}`));
      },
    );
  });

  await textureWait;

  const mesh = object as THREE.SkinnedMesh;
  if (!mesh.isSkinnedMesh) {
    throw new Error(`"${filename}" did not produce a skinned mesh. The PMX may have no skin weights.`);
  }

  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const textureSet = new Set<THREE.Texture>();
  for (const material of materials) {
    const mmd = material as MmdMaterial;
    for (const texture of [mmd.map, mmd.matcap, mmd.gradientMap]) {
      if (texture) textureSet.add(texture);
    }
  }

  const dispose = () => {
    object.traverse((child) => {
      const asMesh = child as THREE.Mesh;
      if (asMesh.geometry) asMesh.geometry.dispose();
      const childMaterials = Array.isArray(asMesh.material) ? asMesh.material : asMesh.material ? [asMesh.material] : [];
      for (const material of childMaterials) {
        const mmd = material as MmdMaterial;
        for (const texture of [mmd.map, mmd.matcap, mmd.gradientMap]) texture?.dispose();
        material.dispose();
      }
    });
    for (const url of objectUrls) URL.revokeObjectURL(url);
  };

  return {
    root: object,
    mesh,
    materials,
    textureCount: textureSet.size,
    dispose,
  };
}

export interface PmxExportReport {
  bytes: number;
  meshCount: number;
  nodeCount: number;
  skinCount: number;
  imageCount: number;
  triangleCount: number;
  morphTargetCount: number;
  animationCount: number;
  materialCount: number;
}

export interface ExportOptions {
  root: THREE.Object3D;
  materials: THREE.Material[];
  /** material index -> true when a diffuse texture is mapped */
  diffuseMapped: Map<number, boolean>;
  /** material index -> texture file name, used for reporting */
  diffuseFiles: Map<number, string | null>;
}

export async function exportPmxGlb(options: ExportOptions): Promise<{ buffer: ArrayBuffer; report: PmxExportReport }> {
  const { root, materials, diffuseMapped } = options;
  const exportMaterials: THREE.MeshStandardMaterial[] = [];
  const meshes: THREE.Mesh[] = [];

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    meshes.push(mesh);
  });

  const originalMaterials = meshes.map((mesh) => mesh.material);
  const materialIndex = new Map<THREE.Material, number>();
  materials.forEach((material, index) => materialIndex.set(material, index));

  for (const mesh of meshes) {
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const converted = list.map((material) => {
      const mmd = material as MmdMaterial;
      const index = materialIndex.get(material) ?? -1;
      const hasDiffuse = index >= 0 ? diffuseMapped.get(index) ?? false : false;
      const map = hasDiffuse && mmd.map && !isTga(options.diffuseFiles.get(index) ?? '') ? mmd.map : null;
      const standard = new THREE.MeshStandardMaterial({
        name: material.name || `material_${index}`,
        color: mmd.color ? mmd.color.clone() : new THREE.Color(0xffffff),
        map,
        transparent: material.transparent,
        opacity: material.opacity,
        alphaTest: material.alphaTest,
        side: material.side,
        depthWrite: material.depthWrite,
        metalness: 0,
        roughness: 0.78,
      });
      if (mmd.emissive) standard.emissive.copy(mmd.emissive);
      standard.userData = {
        convertedFrom: 'MMDToonMaterial',
        me_materialIndex: index,
      };
      exportMaterials.push(standard);
      return standard;
    });
    mesh.material = Array.isArray(mesh.material) ? converted : converted[0];
  }

  // MMD-specific user data can contain cyclic references; keep it out of glTF extras.
  const savedUserData = meshes.map((mesh) => mesh.userData);
  for (const mesh of meshes) mesh.userData = {};

  let buffer: ArrayBuffer;
  try {
    const exporter = new GLTFExporter();
    const result = await exporter.parseAsync(root, {
      binary: true,
      onlyVisible: false,
      includeCustomExtensions: false,
      animations: [],
    });
    if (!(result instanceof ArrayBuffer)) {
      throw new Error('GLB export did not return binary data.');
    }
    buffer = result;
  } finally {
    meshes.forEach((mesh, index) => {
      mesh.material = originalMaterials[index];
      mesh.userData = savedUserData[index];
    });
    for (const material of exportMaterials) material.dispose();
  }

  const glb = parseGlb(new Uint8Array(buffer));
  const json = glb.json as {
    meshes?: Array<{ primitives?: Array<{ targets?: unknown[]; material?: number }> }>;
    nodes?: unknown[];
    skins?: unknown[];
    images?: unknown[];
    materials?: unknown[];
    animations?: unknown[];
  };

  const accessors = (glb.json as { accessors?: Array<{ count: number }> }).accessors ?? [];
  const primitiveList = (glb.json as {
    meshes?: Array<{
      primitives?: Array<{ indices?: number; attributes?: Record<string, number>; targets?: unknown[] }>;
    }>;
  }).meshes ?? [];
  let triangleCount = 0;
  let morphTargetCount = 0;
  for (const mesh of primitiveList) {
    for (const primitive of mesh.primitives ?? []) {
      morphTargetCount += primitive.targets?.length ?? 0;
      const accessorIndex = primitive.indices ?? primitive.attributes?.POSITION;
      const count = accessorIndex !== undefined ? accessors[accessorIndex]?.count ?? 0 : 0;
      triangleCount += Math.floor(count / 3);
    }
  }

  return {
    buffer,
    report: {
      bytes: buffer.byteLength,
      meshCount: json.meshes?.length ?? 0,
      nodeCount: json.nodes?.length ?? 0,
      skinCount: json.skins?.length ?? 0,
      imageCount: json.images?.length ?? 0,
      triangleCount,
      morphTargetCount,
      animationCount: json.animations?.length ?? 0,
      materialCount: json.materials?.length ?? 0,
    },
  };
}
