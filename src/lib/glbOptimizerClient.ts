/* Main-thread client for the streaming GLB optimizer worker. */

import type {
  EstimateResult,
  ProcessResult,
  TextureSettings,
  WorkerAnalysis,
  WorkerProgress,
} from './glbTextures';

export class CancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'CancelledError';
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: WorkerProgress) => void;
  timer?: number;
}

export class GlbOptimizerClient {
  private worker: Worker | null = null;
  private pending = new Map<string, Pending>();
  private sequence = 0;

  constructor(private onReset?: () => void) {}

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('../workers/glbOptimizer.worker.ts', import.meta.url), {
      type: 'module',
      name: 'glb-texture-optimizer',
    });
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as {
        type: string;
        requestId: string;
        progress?: WorkerProgress;
        analysis?: WorkerAnalysis;
        result?: EstimateResult | ProcessResult;
        message?: string;
        kind?: 'memory' | 'file';
      };
      const entry = this.pending.get(message.requestId);
      if (!entry) return;
      if (message.type === 'progress') {
        entry.onProgress?.(message.progress ?? { phase: 'textures', detail: '' });
        return;
      }
      if (entry.timer) window.clearTimeout(entry.timer);
      this.pending.delete(message.requestId);
      if (message.type === 'analyzed') entry.resolve(message.analysis);
      else if (message.type === 'estimated' || message.type === 'processed') entry.resolve(message.result);
      else if (message.type === 'cancelled') entry.reject(new CancelledError());
      else if (message.type === 'error') {
        const error = new Error(message.message || 'The optimizer failed.');
        error.name = message.kind === 'memory' ? 'MemoryError' : 'OptimizeError';
        entry.reject(error);
      }
    };
    worker.onerror = (event) => {
      const error = new Error(
        event.message
          ? `The optimizer worker stopped: ${event.message}`
          : 'The optimizer worker stopped unexpectedly. This usually means the browser ran out of memory.',
      );
      error.name = 'MemoryError';
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
      this.hardReset();
    };
    worker.onmessageerror = () => {
      const error = new Error('The optimizer worker sent data that the page could not read.');
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
      this.hardReset();
    };
    this.worker = worker;
    return worker;
  }

  private request<T>(payload: Record<string, unknown>, onProgress?: (progress: WorkerProgress) => void): Promise<T> {
    const worker = this.ensure();
    this.sequence += 1;
    const requestId = `glb-${this.sequence}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onProgress,
      });
      worker.postMessage({ ...payload, requestId });
    });
  }

  analyze(file: File, onProgress?: (progress: WorkerProgress) => void): Promise<WorkerAnalysis> {
    return this.request<WorkerAnalysis>({ type: 'analyze', file }, onProgress);
  }

  estimate(settings: TextureSettings, onProgress?: (progress: WorkerProgress) => void): Promise<EstimateResult> {
    return this.request<EstimateResult>({ type: 'estimate', settings }, onProgress);
  }

  optimize(settings: TextureSettings, onProgress?: (progress: WorkerProgress) => void): Promise<ProcessResult> {
    return this.request<ProcessResult>({ type: 'process', settings }, onProgress);
  }

  /** Stops running jobs without killing the worker (the cached state stays). */
  cancel() {
    for (const requestId of this.pending.keys()) {
      this.worker?.postMessage({ type: 'cancel', requestId });
    }
  }

  /** Cancel from the user. If a single huge texture cannot stop, reset the worker. */
  cancelWithFallback() {
    this.cancel();
    for (const entry of this.pending.values()) {
      entry.timer = window.setTimeout(() => this.hardReset(), 4000);
    }
  }

  hardReset() {
    for (const entry of this.pending.values()) {
      if (entry.timer) window.clearTimeout(entry.timer);
      entry.reject(new CancelledError());
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
    this.onReset?.();
  }

  reset() {
    this.hardReset();
  }

  dispose() {
    this.hardReset();
  }
}
