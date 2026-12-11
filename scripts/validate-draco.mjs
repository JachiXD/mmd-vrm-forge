/* Dev check: reads a GLB with Draco and/or meshopt and prints its structure. */
import { NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRONOS_EXTENSIONS } from '@gltf-transform/extensions';
import draco3d from 'draco3dgltf';
import { MeshoptDecoder } from 'meshoptimizer';

const io = new NodeIO().registerExtensions([...KHRONOS_EXTENSIONS, EXTMeshoptCompression]).registerDependencies({
  'draco3d.decoder': await draco3d.createDecoderModule(),
  'meshopt.decoder': MeshoptDecoder,
});
const doc = await io.read(process.argv[2]);
let v = 0, t = 0, morphs = 0, prims = 0;
for (const mesh of doc.getRoot().listMeshes()) {
  for (const prim of mesh.listPrimitives()) {
    prims++;
    v += prim.getAttribute('POSITION')?.getCount() ?? 0;
    t += Math.floor((prim.getIndices()?.getCount() ?? 0) / 3);
    morphs += prim.listTargets().length;
  }
}
console.log(JSON.stringify({
  vertices: v, triangles: t, primitives: prims, morphs,
  skins: doc.getRoot().listSkins().length,
  joints: doc.getRoot().listSkins()[0]?.listJoints().length ?? 0,
  materials: doc.getRoot().listMaterials().length,
  textures: doc.getRoot().listTextures().length,
  animations: doc.getRoot().listAnimations().length,
}));
