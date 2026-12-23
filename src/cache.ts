// In-memory LRU of parsed `SourceMapConsumer` instances.
//
// Parsing a source map is expensive (it allocates a WASM-backed index), so we
// keep the hottest maps resident and only touch storage on a cold miss. A TTL
// bounds how long a map can be stale after a re-upload, since uploads go
// straight to object storage and never notify the middleware. The `source-map`
// package requires consumers to be `.destroy()`-ed to free their WASM memory —
// we do that on eviction and on TTL expiry.

import { LRUCache } from "lru-cache";
import { SourceMapConsumer } from "source-map";
import { config } from "./config";
import { mapKey, storage, type MapStorage } from "./storage";

const cache = new LRUCache<string, SourceMapConsumer>({
  max: config.cacheMax,
  ttl: config.cacheTtl * 1000,
  // Expire entries on their own timer (not just on access) so stale consumers
  // are freed even when a bundle stops erroring.
  ttlAutopurge: true,
  dispose: (consumer) => consumer.destroy(),
});

// De-duplicate concurrent loads for the same key so a burst of errors on a
// fresh bundle only reads/parses the map once.
const inflight = new Map<string, Promise<SourceMapConsumer | null>>();

async function load(
  app: string,
  platform: string,
  bundleId: string,
  store: MapStorage,
): Promise<SourceMapConsumer | null> {
  const raw = await store.get(app, platform, bundleId);
  if (!raw) return null;
  return new SourceMapConsumer(JSON.parse(raw));
}

/**
 * Returns a ready `SourceMapConsumer` for the app/platform/bundle, or null if
 * no map has been uploaded. Consumers are owned by the cache — do not destroy
 * the returned instance.
 */
export async function getConsumer(
  app: string,
  platform: string,
  bundleId: string,
  store: MapStorage = storage,
): Promise<SourceMapConsumer | null> {
  const key = mapKey(app, platform, bundleId);

  const cached = cache.get(key);
  if (cached) return cached;

  let pending = inflight.get(key);
  if (!pending) {
    pending = load(app, platform, bundleId, store).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }

  const consumer = await pending;
  if (consumer && !cache.has(key)) cache.set(key, consumer);
  return consumer;
}
