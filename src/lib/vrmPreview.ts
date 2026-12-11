import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, type VRM } from '@pixiv/three-vrm';

export interface VrmPreviewObject {
  root: THREE.Object3D;
  vrm: VRM | null;
  boneCount: number;
  morphTargetCount: number;
  materialCount: number;
  triangleCount: number;
  dispose: () => void;
}

export async function loadVrmPreview(bytes: Uint8Array): Promise<VrmPreviewObject> {
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'model/gltf-binary' });
  const url = URL.createObjectURL(blob);
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));

  let gltf: Awaited<ReturnType<GLTFLoader['loadAsync']>>;
  try {
    gltf = await loader.loadAsync(url);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw new Error(
      `The model could not be opened for preview: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  URL.revokeObjectURL(url);

  const root = gltf.scene;
  root.updateMatrixWorld(true);

  const vrm = (gltf.userData.vrm as VRM | undefined) ?? null;
  const bones = new Set<THREE.Bone>();
  const materials = new Set<THREE.Material>();
  let morphTargetCount = 0;
  let triangleCount = 0;

  root.traverse((child) => {
    if ((child as THREE.Bone).isBone) bones.add(child as THREE.Bone);
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.geometry) {
      const position = mesh.geometry.getAttribute('position');
      const index = mesh.geometry.getIndex();
      triangleCount += Math.floor((index ? index.count : position ? position.count : 0) / 3);
      morphTargetCount += mesh.geometry.morphAttributes.position?.length ?? 0;
    }
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of list) materials.add(material);
    mesh.frustumCulled = false;
  });

  const dispose = () => {
    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry?.dispose();
      const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of list) {
        for (const value of Object.values(material)) {
          if (value instanceof THREE.Texture) value.dispose();
        }
        material.dispose();
      }
    });
  };

  return {
    root,
    vrm,
    boneCount: bones.size,
    morphTargetCount,
    materialCount: materials.size,
    triangleCount,
    dispose,
  };
}
