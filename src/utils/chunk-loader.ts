export interface ChunkLoadProgress {
  loaded: number;
  total: number;
  percent: number; // 0 to 100, or -1 if total is indeterminate
}

export type ChunkProgressCallback = (progress: ChunkLoadProgress) => void;

export interface LoadAssetChunkOptions {
  responseType?: 'blob' | 'arrayBuffer';
  signal?: AbortSignal;
}

export interface LoadedChunkAsset {
  blob: Blob | null;
  blobUrl: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
  dispose: () => void;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Downloads an asset chunk-by-chunk using ReadableStream.
 * Guarantees that 100% of chunks are downloaded before the Promise resolves.
 */
export async function loadAssetChunks(
  url: string,
  onProgress?: ChunkProgressCallback,
  options?: LoadAssetChunkOptions
): Promise<LoadedChunkAsset> {
  const responseType = options?.responseType ?? 'blob';
  const signal = options?.signal;

  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to load asset chunks from '${url}': HTTP ${response.status} ${response.statusText}`);
  }

  const contentLengthHeader = response.headers.get('content-length');
  const total = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
  const contentType = response.headers.get('content-type') || 'application/octet-stream';

  // Fallback if ReadableStream is unavailable in execution environment
  if (!response.body || typeof response.body.getReader !== 'function') {
    if (responseType === 'arrayBuffer') {
      const buffer = await response.arrayBuffer();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      onProgress?.({ loaded: buffer.byteLength, total: buffer.byteLength, percent: 100 });
      return {
        blob: null,
        blobUrl: '',
        arrayBuffer: async () => buffer,
        dispose: () => {}
      };
    }

    const blob = await response.blob();
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    onProgress?.({ loaded: blob.size, total: blob.size, percent: 100 });
    const blobUrl = URL.createObjectURL(blob);
    return {
      blob,
      blobUrl,
      arrayBuffer: () => blob.arrayBuffer(),
      dispose: () => {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch (_) {}
      }
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        if (total > 0) {
          const percent = Math.min(100, Math.round((loaded / total) * 100));
          onProgress?.({ loaded, total, percent });
        } else {
          onProgress?.({ loaded, total: 0, percent: -1 });
        }
      }
    }
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }

  if (total > 0) {
    onProgress?.({ loaded: total, total, percent: 100 });
  }

  if (responseType === 'arrayBuffer') {
    const merged = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks.length = 0;
    const mergedBuffer = merged.buffer;

    return {
      blob: null,
      blobUrl: '',
      arrayBuffer: async () => mergedBuffer,
      dispose: () => {}
    };
  }

  const blob = new Blob(chunks, { type: contentType });
  chunks.length = 0;
  const blobUrl = URL.createObjectURL(blob);

  return {
    blob,
    blobUrl,
    arrayBuffer: () => blob.arrayBuffer(),
    dispose: () => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch (_) {}
    }
  };
}
