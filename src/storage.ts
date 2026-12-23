// S3-compatible storage layer for source maps.
//
// The middleware only depends on the `MapStorage` interface. Any S3-compatible
// backend works (AWS S3, MinIO, Cloudflare R2, DigitalOcean Spaces, …), so the
// service stays stateless — no local volume to persist.

import { S3Client } from "bun";
import { config } from "./config";

/**
 * Deterministic key for a bundle: `[app]/[platform]/[bundleId]`. Not the app version, which
 * over-the-air updates share with the build they update.
 */
export function mapKey(app: string, platform: string, bundleId: string): string {
  return `${app}/${platform}/${bundleId}`;
}

export interface PresignedUpload {
  /** Deterministic storage key, `[app]/[platform]/[bundleId]`. */
  key: string;
  /** Presigned PUT URL CI uploads the raw `.map` bytes to. */
  url: string;
  /** Seconds until the URL expires. */
  expiresIn: number;
}

export interface MapStorage {
  /** Return the raw source-map JSON string, or null if not stored. */
  get(app: string, platform: string, bundleId: string): Promise<string | null>;
  /** Whether a map exists for the given app/platform/bundle. */
  has(app: string, platform: string, bundleId: string): Promise<boolean>;
  /**
   * Mint a presigned URL CI can PUT a map to directly, keeping large uploads
   * off the middleware.
   */
  presignUpload(
    app: string,
    platform: string,
    bundleId: string,
    expiresIn: number,
  ): PresignedUpload;
}

/** S3-compatible backend using Bun's native S3 client. */
export class S3MapStorage implements MapStorage {
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(opts = config.storage.s3) {
    if (!opts.bucket) {
      throw new Error("S3 storage requires S3_BUCKET to be set");
    }
    this.prefix = opts.prefix;
    this.client = new S3Client({
      bucket: opts.bucket,
      region: opts.region,
      endpoint: opts.endpoint,
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
    });
  }

  private key(app: string, platform: string, bundleId: string): string {
    return `${this.prefix}${mapKey(app, platform, bundleId)}.map`;
  }

  presignUpload(
    app: string,
    platform: string,
    bundleId: string,
    expiresIn: number,
  ): PresignedUpload {
    const url = this.client.presign(this.key(app, platform, bundleId), {
      method: "PUT",
      expiresIn,
    });
    return { key: mapKey(app, platform, bundleId), url, expiresIn };
  }

  async get(app: string, platform: string, bundleId: string): Promise<string | null> {
    const file = this.client.file(this.key(app, platform, bundleId));
    if (!(await file.exists())) return null;
    return file.text();
  }

  async has(app: string, platform: string, bundleId: string): Promise<boolean> {
    return this.client.file(this.key(app, platform, bundleId)).exists();
  }
}

export const storage: MapStorage = new S3MapStorage();
