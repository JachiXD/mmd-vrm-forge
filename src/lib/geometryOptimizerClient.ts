/* Main-thread client for the glTF-Transform geometry worker. */

import type { GeometryAnalysis, GeometrySettings } from './glbGeometry';

export class GeometryCancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'CancelledError';
  }
}

export type GeometryStepId = 'read' | 'cleanup' | 'simplify' | 'compress' | 'write' | 'done';

export interface GeometryProgress {
  step: GeometryStepId;
  detail: string;
  value?: number;
  total?: number;
}

export interface GeometryResult {
  blob: Blob;
  before: GeometryAnalysis;
  after: GeometryAnalysis;
  originalSize: number;
  outputSize: number;
  geometryBefore: number;
  geometryAfter: number;
  vertexBefore: number;
  vertexAfter: number;
  triangleBefore: number;
  triangleAfter: number;
  quality: 'none' | 'very low' | 'low' | 'medium' | 'high';
  qualityNote: string;
  warnings: string[];
  preserved: {
    skins: number;
    bones: number;
    morphTargets: number;
    materials: number;
    animations: number;
  };
  settings: GeometrySettings;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: GeometryProgress) => void;
}

export class GeometryOptimizerClient {
  private worker: Worker | null = null;
  private pending = new Map<string, Pending>();
  private sequence = 0;

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('../workers/geometryOptimizer.worker.ts', import.meta.url), {
      type: 'module',
      name: 'glb-geometry-optimizer',
    });
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as {
        type: string;
        requestId: string;
        progress?: GeometryProgress;
        analysis?: GeometryAnalysis;
        result?: GeometryResult;
        message?: string;
        kind?: 'memory' | 'file';
      };
      const entry = this.pending.get(message.requestId);
      if (!entry) return;
      if (message.type === 'progress') {
        entry.onProgress?.(message.progress ?? { step: 'read', detail: '' });
        return;
      }
      this.pending.delete(message.requestId);
      if (message.type === 'analyzed') entry.resolve(message.analysis);
      else if (message.type === 'processed') entry.resolve(message.result);
      else if (message.type === 'cancelled') entry.reject(new GeometryCancelledError());
      else if (message.type === 'error') {
        const error = new Error(message.message || 'Geometry optimization failed.');
        error.name = message.kind === 'memory' ? 'MemoryError' : 'GeometryError';
        entry.reject(error);
      }
    };
    worker.onerror = (event) => {
      const error = new Error(
        event.message
          ? `The geometry worker stopped: ${event.message}`
          : 'The geometry worker stopped. This usually means the browser ran out of memory.',
      );
      error.name = 'MemoryError';
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
      this.terminate();
    };
    this.worker = worker;
    return worker;
  }

  private request<T>(payload: Record<string, unknown>, onProgress?: (progress: GeometryProgress) => void): Promise<T> {
    const worker = this.ensure();
    this.sequence += 1;
    const requestId = `geometry-${this.sequence}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, { resolve: resolve as (value: unknown) => void, reject, onProgress });
      worker.postMessage({ ...payload, requestId });
    });
  }

  analyze(file: File, onProgress?: (progress: GeometryProgress) => void): Promise<GeometryAnalysis> {
    return this.request<GeometryAnalysis>({ type: 'ganalyze', file }, onProgress);
  }

  process(file: File, settings: GeometrySettings, onProgress?: (progress: GeometryProgress) => void): Promise<GeometryResult> {
    return this.request<GeometryResult>({ type: 'gprocess', file, settings }, onProgress);
  }

  cancel() {
    for (const requestId of this.pending.keys()) this.worker?.postMessage({ type: 'gcancel', requestId });
  }

  terminate() {
    for (const entry of this.pending.values()) entry.reject(new GeometryCancelledError());
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }

  dispose() {
    this.terminate();
  }
}
