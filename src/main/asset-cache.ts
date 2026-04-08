import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import * as http from "http";
import { MascotConfig, MascotAssets } from "../shared/types";

const CACHE_DIR_NAME = "notchy-asset-cache";

class AssetCache {
  private cacheDir: string;
  private downloading = new Map<string, Promise<string>>();

  constructor() {
    this.cacheDir = path.join(app.getPath("userData"), CACHE_DIR_NAME);
    this.ensureDir(this.cacheDir);
  }

  /** Get the local file:// URL for an asset, downloading if needed */
  async getLocalUrl(remoteUrl: string): Promise<string> {
    if (!remoteUrl || remoteUrl.startsWith("file://")) return remoteUrl;

    const localPath = this.urlToLocalPath(remoteUrl);
    if (fs.existsSync(localPath)) {
      return this.toFileUrl(localPath);
    }

    return this.download(remoteUrl, localPath);
  }

  /** Pre-cache all assets for a mascot config (downloads in background) */
  async cacheConfigAssets(config: MascotConfig): Promise<MascotConfig> {
    const collectionDir = path.join(
      this.cacheDir,
      this.sanitizeName(config.name),
    );
    this.ensureDir(collectionDir);

    // Cache node assets
    for (const node of config.nodes) {
      if (node.assets) {
        node.assets = await this.cacheAssetGroup(node.assets, collectionDir);
      }
      // Also cache transparentThumbnailUrl (Masko native format)
      if (
        node.transparentThumbnailUrl &&
        !node.transparentThumbnailUrl.startsWith("file://")
      ) {
        const local = await this.downloadToDir(
          node.transparentThumbnailUrl,
          collectionDir,
        );
        if (local) {
          node.transparentThumbnailUrl = this.toFileUrl(local);
        }
      }
    }

    // Cache edge assets
    for (const edge of config.edges) {
      if (edge.assets) {
        edge.assets = await this.cacheAssetGroup(edge.assets, collectionDir);
      }
      // Also cache legacy videos field
      if (edge.videos?.webm) {
        const localWebm = await this.downloadToDir(
          edge.videos.webm,
          collectionDir,
        );
        if (localWebm) edge.videos.webm = this.toFileUrl(localWebm);
      }
    }

    return config;
  }

  /** Check if assets for a collection are cached */
  isCollectionCached(collectionName: string): boolean {
    const collectionDir = path.join(
      this.cacheDir,
      this.sanitizeName(collectionName),
    );
    return fs.existsSync(collectionDir);
  }

  /** Delete cached assets for a collection */
  deleteCollection(collectionName: string): void {
    const collectionDir = path.join(
      this.cacheDir,
      this.sanitizeName(collectionName),
    );
    if (fs.existsSync(collectionDir)) {
      fs.rmSync(collectionDir, { recursive: true, force: true });
    }
  }

  /** Get total cache size in bytes */
  getCacheSize(): number {
    return this.dirSize(this.cacheDir);
  }

  /** Clear entire cache */
  clearAll(): void {
    if (fs.existsSync(this.cacheDir)) {
      fs.rmSync(this.cacheDir, { recursive: true, force: true });
      this.ensureDir(this.cacheDir);
    }
  }

  private async cacheAssetGroup(
    assets: MascotAssets,
    dir: string,
  ): Promise<MascotAssets> {
    const cached = { ...assets };

    if (assets.transparentImage) {
      const local = await this.downloadToDir(assets.transparentImage, dir);
      if (local) cached.localPath = this.toFileUrl(local);
    } else if (assets.image) {
      const local = await this.downloadToDir(assets.image, dir);
      if (local) cached.localPath = this.toFileUrl(local);
    }

    // Prefer transparent webm for video playback on Windows/Electron
    const videoUrl = assets.transparentVideoWebm || assets.video;
    if (videoUrl) {
      const local = await this.downloadToDir(videoUrl, dir);
      if (local) cached.localVideoPath = this.toFileUrl(local);
    }

    return cached;
  }

  private async downloadToDir(
    url: string,
    dir: string,
  ): Promise<string | null> {
    try {
      const filename = this.urlToFilename(url);
      const localPath = path.join(dir, filename);

      if (fs.existsSync(localPath)) return localPath;

      await this.download(url, localPath);
      return localPath;
    } catch (err) {
      console.error("[AssetCache] Download failed:", url, err);
      return null;
    }
  }

  private download(url: string, localPath: string): Promise<string> {
    // Deduplicate concurrent downloads of the same URL
    if (this.downloading.has(url)) {
      return this.downloading.get(url)!;
    }

    const promise = new Promise<string>((resolve, reject) => {
      const dir = path.dirname(localPath);
      this.ensureDir(dir);

      const file = fs.createWriteStream(localPath);
      const client = url.startsWith("https") ? https : http;

      client
        .get(url, (res) => {
          // Follow redirects
          if (res.statusCode === 301 || res.statusCode === 302) {
            const redirect = res.headers.location;
            if (redirect) {
              file.close();
              fs.unlinkSync(localPath);
              this.download(redirect, localPath).then(resolve).catch(reject);
              return;
            }
          }

          if (res.statusCode !== 200) {
            file.close();
            fs.unlinkSync(localPath);
            reject(new Error(`HTTP ${res.statusCode} for ${url}`));
            return;
          }

          res.pipe(file);
          file.on("finish", () => {
            file.close();
            resolve(this.toFileUrl(localPath));
          });
        })
        .on("error", (err) => {
          file.close();
          if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
          reject(err);
        });
    });

    this.downloading.set(url, promise);
    promise.finally(() => this.downloading.delete(url));

    return promise;
  }

  private urlToLocalPath(url: string): string {
    const filename = this.urlToFilename(url);
    return path.join(this.cacheDir, filename);
  }

  private urlToFilename(url: string): string {
    // Extract the last path segment as filename
    const urlObj = new URL(url);
    const segments = urlObj.pathname.split("/").filter(Boolean);
    return segments[segments.length - 1] || "asset";
  }

  private sanitizeName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-");
  }

  private toFileUrl(localPath: string): string {
    // Convert Windows path to file:// URL
    return "file:///" + localPath.replace(/\\/g, "/");
  }

  private ensureDir(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private dirSize(dir: string): number {
    if (!fs.existsSync(dir)) return 0;
    let size = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        size += this.dirSize(fullPath);
      } else {
        size += fs.statSync(fullPath).size;
      }
    }
    return size;
  }
}

export const assetCache = new AssetCache();
