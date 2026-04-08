import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { MascotConfig } from "../shared/types";

const DEFAULT_MASCOT: MascotConfig = {
  version: "2.0",
  name: "Notchy Default",
  initialNode: "idle",
  autoPlay: true,
  nodes: [
    { id: "idle", name: "Idle" },
    { id: "working", name: "Working" },
    { id: "alert", name: "Needs Attention" },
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
      target: "alert",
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
      source: "alert",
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

  listMascots(): Array<{ name: string; isActive: boolean }> {
    return Array.from(this.mascots.keys()).map((name) => ({
      name,
      isActive: name === this.activeMascotName,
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

  importMascot(config: MascotConfig): void {
    const name = config.name || `custom-${Date.now()}`;
    this.mascots.set(name, config);
    this.saveMascot(name, config);
    this.saveIndex();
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
    // Always include default mascot
    this.mascots.set("default", DEFAULT_MASCOT);

    // Load custom mascots
    try {
      const indexPath = path.join(this.storePath, "index.json");
      if (fs.existsSync(indexPath)) {
        const index = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
        this.activeMascotName = index.active || "default";

        for (const name of index.mascots || []) {
          const configPath = path.join(this.storePath, `${name}.json`);
          if (fs.existsSync(configPath)) {
            try {
              const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
              this.mascots.set(name, config);
            } catch {
              // Skip corrupted configs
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
      const configPath = path.join(this.storePath, `${name}.json`);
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
