import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Icon } from './Icon';

export interface ThreePreviewProps {
  object: THREE.Object3D | null;
  onFrame?: (delta: number) => void;
  hud?: string[];
  emptyTitle?: string;
  emptyHint?: string;
  small?: boolean;
  onError?: (message: string) => void;
}

interface PreviewState {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  renderer: THREE.WebGLRenderer;
  object: THREE.Object3D | null;
}

export function ThreePreview({
  object,
  onFrame,
  hud = [],
  emptyTitle = 'Nothing loaded yet',
  emptyHint = 'Upload a model to see it here.',
  small = false,
  onError,
}: ThreePreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<PreviewState | null>(null);
  const [ready, setReady] = useState(0);
  const frameRef = useRef(onFrame);
  frameRef.current = onFrame;
  const errorRef = useRef(onError);
  errorRef.current = onError;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    } catch (error) {
      errorRef.current?.(
        `WebGL is not available in this browser, so the 3D preview cannot start: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x0b0d11, 1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0d11);

    const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 4000);
    camera.position.set(0, 8, 28);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.screenSpacePanning = true;
    controls.minDistance = 0.3;
    controls.maxDistance = 4000;

    scene.add(new THREE.HemisphereLight(0xffffff, 0x2a3240, 1.35));
    const key = new THREE.DirectionalLight(0xffffff, 2.1);
    key.position.set(6, 12, 8);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.8);
    fill.position.set(-8, 4, -6);
    scene.add(fill);

    const resize = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width === 0 || height === 0) return;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();

    const state: PreviewState = { scene, camera, controls, renderer, object: null };
    stateRef.current = state;
    setReady((value) => value + 1);

    let raf = 0;
    const clock = new THREE.Clock();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const delta = clock.getDelta();
      controls.update();
      try {
        frameRef.current?.(delta);
      } catch {
        // A preview hook must never stop the render loop.
      }
      renderer.render(scene, camera);
    };
    loop();

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      controls.dispose();
      if (state.object) scene.remove(state.object);
      stateRef.current = null;
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    if (state.object) state.scene.remove(state.object);
    state.object = object;
    if (!object) return;

    state.scene.add(object);
    object.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z) * 0.5 || 1;

    const vFov = THREE.MathUtils.degToRad(state.camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.2, state.camera.aspect));
    const distance = Math.max(radius / Math.sin(vFov / 2), radius / Math.sin(hFov / 2)) * 1.18;
    const direction = new THREE.Vector3(0, 0.28, 1).normalize();

    state.camera.near = Math.max(0.01, radius / 100);
    state.camera.far = radius * 300;
    state.camera.position.copy(center).addScaledVector(direction, distance);
    state.camera.updateProjectionMatrix();
    state.controls.target.copy(center);
    state.controls.minDistance = Math.max(0.05, radius * 0.3);
    state.controls.maxDistance = radius * 40;
    state.controls.update();
  }, [object, ready]);

  return (
    <div className={`viewer${small ? ' small' : ''}`} ref={containerRef}>
      {!object && (
        <div className="viewer-empty">
          <Icon name="cube" size={30} style={{ margin: '0 auto', color: 'var(--faint)' }} />
          <div className="big">{emptyTitle}</div>
          <div>{emptyHint}</div>
        </div>
      )}
      {hud.length > 0 && (
        <div className="viewer-hud">
          {hud.map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>
      )}
    </div>
  );
}
