import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { MascotConfig, MaskoCollection } from "../shared/types";
import { importMaskoCollection } from "./masko-importer";
import { assetCache } from "./asset-cache";

const DEFAULT_MASCOT: MascotConfig = {
  version: "2.0",
  name: "Notchy Default",
  initialNode: "idle",
  autoPlay: true,
  sourceFormat: "notchy",
  nodes: [
    { id: "idle", name: "Idle" },
    { id: "working", name: "Working" },
    { id: "thinking", name: "Thinking" },
    { id: "needs-attention", name: "Needs Attention" },
    { id: "compacting", name: "Compacting" },
  ],
  edges: [
    {
      id: "idle-to-working",
      source: "*",
      target: "working",
      isLoop: false,
      conditions: [{ input: "agent::isWorking", op: "==", value: true }],
      priority: 10,
    },
    {
      id: "any-to-alert",
      source: "*",
      target: "needs-attention",
      isLoop: false,
      conditions: [{ input: "agent::isAlert", op: "==", value: true }],
      priority: 20,
    },
    {
      id: "any-to-compacting",
      source: "*",
      target: "compacting",
      isLoop: false,
      conditions: [{ input: "agent::isCompacting", op: "==", value: true }],
      priority: 15,
    },
    {
      id: "working-to-idle",
      source: "working",
      target: "idle",
      isLoop: false,
      conditions: [{ input: "agent::isIdle", op: "==", value: true }],
      priority: 5,
    },
    {
      id: "alert-to-idle",
      source: "needs-attention",
      target: "idle",
      isLoop: false,
      conditions: [
        { input: "agent::isAlert", op: "==", value: false },
        { input: "agent::isIdle", op: "==", value: true },
      ],
      priority: 5,
    },
    {
      id: "compacting-to-idle",
      source: "compacting",
      target: "idle",
      isLoop: false,
      conditions: [{ input: "agent::isCompacting", op: "==", value: false }],
      priority: 5,
    },
  ],
  inputs: [],
};

class MascotStore {
  private mascots: Map<string, MascotConfig> = new Map();
  private activeMascotName = "default";
  private storePath: string;

  constructor() {
    this.storePath = path.join(app.getPath("userData"), "notchy-mascots");
    this.ensureDir();
    this.load();
  }

  listMascots(): Array<{
    name: string;
    isActive: boolean;
    sourceFormat: string;
  }> {
    return Array.from(this.mascots.entries()).map(([name, config]) => ({
      name,
      isActive: name === this.activeMascotName,
      sourceFormat: config.sourceFormat || "notchy",
    }));
  }

  getActiveMascot(): MascotConfig {
    return this.mascots.get(this.activeMascotName) || DEFAULT_MASCOT;
  }

  getActiveMascotName(): string {
    return this.activeMascotName;
  }

  setActiveMascot(name: string): boolean {
    if (this.mascots.has(name)) {
      this.activeMascotName = name;
      this.saveIndex();
      return true;
    }
    return false;
  }

  /** Import a Notchy-native mascot config (no asset caching) */
  importMascotSync(config: MascotConfig): void {
    const name = config.name || "custom-" + Date.now();
    this.mascots.set(name, config);
    this.saveMascot(name, config);
    this.saveIndex();
  }

  /** Import a mascot config and cache its remote assets */
  async importMascot(config: MascotConfig): Promise<MascotConfig> {
    const name = config.name || "custom-" + Date.now();

    // Cache remote assets locally
    try {
      config = await assetCache.cacheConfigAssets(config);
      console.log("[MascotStore] Assets cached for:", name);
    } catch (err) {
      console.error(
        "[MascotStore] Asset caching failed (using remote URLs):",
        err,
      );
    }

    this.mascots.set(name, config);
    this.saveMascot(name, config);
    this.saveIndex();
    return config;
  }

  /** Import a Masko.ai JSON collection and convert + cache assets */
  async importMaskoCollection(raw: MaskoCollection): Promise<MascotConfig> {
    // Convert Masko format → MascotConfig
    let config = importMaskoCollection(raw);

    // Download and cache all assets locally
    try {
      config = await assetCache.cacheConfigAssets(config);
      console.log("[MascotStore] Assets cached for:", config.name);
    } catch (err) {
      console.error(
        "[MascotStore] Asset caching failed (using remote URLs):",
        err,
      );
    }

    // Save
    const name = config.name;
    this.mascots.set(name, config);
    this.saveMascot(name, config);
    this.saveIndex();

    return config;
  }

  /** Import from a JSON file path (auto-detects Masko vs Notchy format) */
  async importFromFile(filePath: string): Promise<MascotConfig> {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));

    if (raw.collection && Array.isArray(raw.items)) {
      // Masko format
      return this.importMaskoCollection(raw);
    } else if (raw.nodes && raw.edges) {
      // Native Masko format (e.g. Stitch Gemini 3D) — cache assets too
      return this.importMascot(raw);
    } else {
      throw new Error(
        "Unrecognized mascot format. Expected Masko collection or Notchy config.",
      );
    }
  }

  /** Import from a JSON string (auto-detects format) */
  async importFromJson(jsonString: string): Promise<MascotConfig> {
    const raw = JSON.parse(jsonString);

    if (raw.collection && Array.isArray(raw.items)) {
      return this.importMaskoCollection(raw);
    } else if (raw.nodes && raw.edges) {
      // Native Masko format — cache assets
      return this.importMascot(raw);
    } else {
      throw new Error("Unrecognized mascot format.");
    }
  }

  removeMascot(name: string): boolean {
    if (name === "default") return false; // Can't remove default
    if (!this.mascots.has(name)) return false;

    this.mascots.delete(name);
    // Delete config file
    const configPath = path.join(this.storePath, name + ".json");
    if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
    // Delete cached assets
    assetCache.deleteCollection(name);

    if (this.activeMascotName === name) {
      this.activeMascotName = "default";
    }
    this.saveIndex();
    return true;
  }

  getMascot(name: string): MascotConfig | null {
    return this.mascots.get(name) || null;
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.storePath)) {
      fs.mkdirSync(this.storePath, { recursive: true });
    }
  }

  private load(): void {
    this.mascots.set("default", DEFAULT_MASCOT);

    try {
      const indexPath = path.join(this.storePath, "index.json");
      if (fs.existsSync(indexPath)) {
        const index = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
        this.activeMascotName = index.active || "default";

        for (const name of index.mascots || []) {
          const configPath = path.join(this.storePath, name + ".json");
          if (fs.existsSync(configPath)) {
            try {
              const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
              this.mascots.set(name, config);
            } catch {
              // Skip corrupted
            }
          }
        }
      }
    } catch {
      // Start with defaults
    }
  }

  private saveMascot(name: string, config: MascotConfig): void {
    try {
      const configPath = path.join(this.storePath, name + ".json");
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    } catch (err) {
      console.error("[MascotStore] Failed to save mascot:", err);
    }
  }

  private saveIndex(): void {
    try {
      const indexPath = path.join(this.storePath, "index.json");
      const mascotNames = Array.from(this.mascots.keys()).filter(
        (n) => n !== "default",
      );
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          { active: this.activeMascotName, mascots: mascotNames },
          null,
          2,
        ),
      );
    } catch (err) {
      console.error("[MascotStore] Failed to save index:", err);
    }
  }
}

export const mascotStore = new MascotStore();
