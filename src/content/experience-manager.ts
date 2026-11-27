import * as THREE from 'three';
import { TargetExperience, RenderableItem } from './types.js';
import { createTextItem } from './item-text.js';
import { createImageItem } from './item-image.js';
import { createVideoItem } from './item-video.js';
import { createModelItem } from './item-model.js';

export interface LoadedExperience {
  targetId: string;
  group: THREE.Group;
  items: RenderableItem[];
  dispose: () => void;
  play: () => void;
  pause: () => void;
  update: (delta: number) => void;
  isLoaded: boolean;
  whenLoaded: Promise<void>;
}

interface LoadingProgressState {
  progressListeners: Set<(percent: number, message: string) => void>;
  lastProgress?: { percent: number; message: string };
}

export class ExperienceManager {
  private experiences: Record<string, TargetExperience>;
  private lruCache: Map<string, LoadedExperience> = new Map();
  private loadingProgressMap: WeakMap<LoadedExperience, LoadingProgressState> = new WeakMap();
  private maxCacheSize: number;
  private onTimeMeasured?: (targetId: string, timeMs: number) => void;

  constructor(
    experiences: Record<string, TargetExperience>,
    options: { maxCacheSize?: number; onTimeMeasured?: (targetId: string, timeMs: number) => void } = {}
  ) {
    this.experiences = experiences;
    this.maxCacheSize = options.maxCacheSize || 3;
    this.onTimeMeasured = options.onTimeMeasured;
  }

  /**
   * Checks if target content is already loaded in LRU cache and all its assets are ready
   */
  public hasTargetLoaded(targetId: string): boolean {
    const exp = this.lruCache.get(targetId);
    return !!(exp && exp.isLoaded);
  }

  /**
   * Retrieves or progressively loads target experience onto the anchor group
   */
  public async loadTargetExperience(
    targetId: string,
    anchorGroup: THREE.Group,
    onProgress?: (percent: number, message: string) => void
  ): Promise<LoadedExperience> {
    const startTime = performance.now();

    // 1. Cache hit (Instant on re-detection)
    if (this.lruCache.has(targetId)) {
      const existing = this.lruCache.get(targetId)!;
      // Refresh LRU position
      this.lruCache.delete(targetId);
      this.lruCache.set(targetId, existing);

      if (onProgress && !existing.isLoaded) {
        const progressState = this.loadingProgressMap.get(existing);
        if (progressState) {
          progressState.progressListeners.add(onProgress);
          if (progressState.lastProgress) {
            onProgress(progressState.lastProgress.percent, progressState.lastProgress.message);
          }
        }
      }

      if (!anchorGroup.children.includes(existing.group)) {
        anchorGroup.add(existing.group);
      }
      existing.play();

      if (this.onTimeMeasured) {
        this.onTimeMeasured(targetId, Math.round(performance.now() - startTime));
      }
      return existing;
    }

    const expConfig = this.experiences[targetId];
    const experienceGroup = new THREE.Group();
    anchorGroup.add(experienceGroup);

    const loadedItems: RenderableItem[] = [];

    if (!expConfig || !expConfig.items || expConfig.items.length === 0) {
      const emptyExp: LoadedExperience = {
        targetId,
        group: experienceGroup,
        items: [],
        isLoaded: true,
        whenLoaded: Promise.resolve(),
        play: () => {},
        pause: () => {},
        update: () => {},
        dispose: () => {
          anchorGroup.remove(experienceGroup);
        }
      };
      this.putLRU(targetId, emptyExp);
      return emptyExp;
    }

    const progressListeners = new Set<(percent: number, message: string) => void>();
    if (onProgress) {
      progressListeners.add(onProgress);
    }
    const progressState: LoadingProgressState = { progressListeners };

    const frameAnimations = new Set<(delta: number) => void>();
    let isPaused = false;
    let isDisposed = false;

    // Sort items by progressive reveal hierarchy:
    // 1. text (0ms) -> 2. image & video (small assets) -> 3. model
    const textItems = expConfig.items.filter((i) => i.type === 'text');
    const imageItems = expConfig.items.filter((i) => i.type === 'image');
    const videoItems = expConfig.items.filter((i) => i.type === 'video');
    const modelItems = expConfig.items.filter((i) => i.type === 'model');

    // Stage 1: Reveal instant items (text)
    for (const item of textItems) {
      const renderable = createTextItem(item);
      experienceGroup.add(renderable.object3d);
      loadedItems.push(renderable);
    }

    // Notify time-to-first-content immediately upon stage 1 mounting
    if (this.onTimeMeasured) {
      this.onTimeMeasured(targetId, Math.round(performance.now() - startTime));
    }

    // Chunk progress tracker across all downloadable assets for this target
    const assetProgressMap = new Map<string, { loaded: number; total: number }>();
    const emitProgress = (percent: number, message: string) => {
      if (isDisposed) return;
      progressState.lastProgress = { percent, message };
      progressState.progressListeners.forEach((listener) => listener(percent, message));
    };

    const notifyChunkProgress = () => {
      let totalLoaded = 0;
      let totalExpected = 0;
      let hasIndeterminate = false;

      for (const p of assetProgressMap.values()) {
        totalLoaded += p.loaded;
        if (p.total > 0) {
          totalExpected += p.total;
        } else {
          hasIndeterminate = true;
        }
      }

      if (totalExpected > 0 && !hasIndeterminate) {
        const percent = Math.min(100, Math.round((totalLoaded / totalExpected) * 100));
        emitProgress(percent, `Loading AR content... ${percent}%`);
      } else if (totalLoaded > 0) {
        const mb = (totalLoaded / (1024 * 1024)).toFixed(1);
        emitProgress(-1, `Loading AR content... (${mb} MB)`);
      } else {
        emitProgress(-1, 'Loading AR content...');
      }
    };

    // Stage 2 & 3: Load image and video streams in parallel (all chunks streamed)
    const parallelMediaPromises = [
      ...imageItems.map(async (item, idx) => {
        const key = `img_${idx}`;
        const renderable = await createImageItem(item, (p) => {
          assetProgressMap.set(key, { loaded: p.loaded, total: p.total });
          notifyChunkProgress();
        });
        if (isDisposed) {
          renderable.dispose();
          return;
        }
        experienceGroup.add(renderable.object3d);
        loadedItems.push(renderable);
      }),
      ...videoItems.map(async (item, idx) => {
        const key = `vid_${idx}`;
        const renderable = await createVideoItem(item, (p) => {
          assetProgressMap.set(key, { loaded: p.loaded, total: p.total });
          notifyChunkProgress();
        });
        if (isDisposed) {
          renderable.dispose();
          return;
        }
        experienceGroup.add(renderable.object3d);
        loadedItems.push(renderable);
        if (!isPaused) {
          renderable.play?.();
        }
      })
    ];

    // Stage 4: Load 3D models (with temporary on-anchor indicator, all chunks streamed)
    const modelPromises = modelItems.map(async (item, idx) => {
      const key = `model_${idx}`;
      // Small on-anchor spinning ring marker until model arrives
      const placeholderGeo = new THREE.RingGeometry(0.07, 0.09, 32);
      const placeholderMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide });
      const placeholder = new THREE.Mesh(placeholderGeo, placeholderMat);
      if (item.position) placeholder.position.set(item.position[0], item.position[1], item.position[2]);
      experienceGroup.add(placeholder);

      const spinAnimation = (delta: number) => {
        placeholder.rotation.z += delta * 3.0;
      };
      frameAnimations.add(spinAnimation);

      const cleanupPlaceholder = () => {
        frameAnimations.delete(spinAnimation);
        experienceGroup.remove(placeholder);
        placeholderGeo.dispose();
        placeholderMat.dispose();
      };

      try {
        const renderable = await createModelItem(item, (p) => {
          assetProgressMap.set(key, { loaded: p.loaded, total: p.total });
          notifyChunkProgress();
        });
        cleanupPlaceholder();

        if (isDisposed) {
          renderable.dispose();
          return;
        }

        // Fade-in model via frame-rate-independent entrance scale
        let scaleProgress = 0.01;
        renderable.object3d.scale.setScalar(scaleProgress);
        experienceGroup.add(renderable.object3d);
        loadedItems.push(renderable);

        const entranceAnimation = (delta: number) => {
          scaleProgress = Math.min(1, scaleProgress + delta * 6.0);
          renderable.object3d.scale.setScalar(scaleProgress);
          if (scaleProgress >= 1) {
            frameAnimations.delete(entranceAnimation);
          }
        };
        frameAnimations.add(entranceAnimation);

        if (!isPaused) {
          renderable.play?.();
        }
      } catch (err) {
        cleanupPlaceholder();
        console.error(`Error loading model for target ${targetId}:`, err);
      }
    });

    let markLoaded: () => void = () => {};
    const whenLoaded = new Promise<void>((resolve) => {
      markLoaded = resolve;
    });

    const loadedExp: LoadedExperience = {
      targetId,
      group: experienceGroup,
      items: loadedItems,
      isLoaded: false,
      whenLoaded,
      play: () => {
        if (isDisposed) return;
        isPaused = false;
        loadedItems.forEach((i) => i.play?.());
      },
      pause: () => {
        isPaused = true;
        loadedItems.forEach((i) => i.pause?.());
      },
      update: (delta: number) => {
        if (isPaused || isDisposed) return;
        frameAnimations.forEach((animate) => animate(delta));
        loadedItems.forEach((i) => i.update?.(delta));
      },
      dispose: () => {
        isDisposed = true;
        isPaused = true;
        frameAnimations.clear();
        progressState.progressListeners.clear();
        anchorGroup.remove(experienceGroup);
        loadedItems.forEach((i) => i.dispose());
        loadedItems.length = 0;
      }
    };

    this.loadingProgressMap.set(loadedExp, progressState);

    if (parallelMediaPromises.length === 0 && modelPromises.length === 0) {
      loadedExp.isLoaded = true;
      progressState.progressListeners.clear();
      markLoaded();
    } else {
      Promise.all([...parallelMediaPromises, ...modelPromises])
        .then(() => {
          loadedExp.isLoaded = true;
          progressState.progressListeners.clear();
          markLoaded();
        })
        .catch((err) => {
          console.error(`Error loading assets for ${targetId}:`, err);
          loadedExp.isLoaded = true;
          progressState.progressListeners.clear();
          markLoaded();
        });
    }

    this.putLRU(targetId, loadedExp);
    return loadedExp;
  }

  /**
   * LRU eviction management
   */
  private putLRU(targetId: string, exp: LoadedExperience) {
    if (this.lruCache.has(targetId)) {
      this.lruCache.delete(targetId);
    } else if (this.lruCache.size >= this.maxCacheSize) {
      // Evict oldest entry
      const oldestKey = this.lruCache.keys().next().value;
      if (oldestKey) {
        const evicted = this.lruCache.get(oldestKey);
        if (evicted) {
          console.log(`[ExperienceManager] LRU evicting oldest target '${oldestKey}' to reclaim memory.`);
          evicted.dispose();
        }
        this.lruCache.delete(oldestKey);
      }
    }
    this.lruCache.set(targetId, exp);
  }

  /**
   * Disposes all loaded experiences
   */
  public disposeAll() {
    this.lruCache.forEach((exp) => exp.dispose());
    this.lruCache.clear();
  }
}
