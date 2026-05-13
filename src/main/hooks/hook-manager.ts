import {
  CliProvider,
  CliIntegrationStatus,
  HookRuntime,
} from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";
import { claudeCodeProvider } from "./claude-code-provider";
import { codexCliProvider } from "./codex-cli-provider";
import { geminiCliProvider } from "./gemini-cli-provider";
import { copilotCliProvider } from "./copilot-cli-provider";
import { settingsManager } from "../settings-manager";
import { audit } from "../audit-logger";

interface ProviderInfo {
  id: CliProvider;
  name: string;
  status: HookProviderStatus;
}

class HookManager {
  private providers = new Map<CliProvider, HookProvider>();

  constructor() {
    // Register all built-in providers
    this.providers.set(claudeCodeProvider.providerId, claudeCodeProvider);
    this.providers.set(codexCliProvider.providerId, codexCliProvider);
    this.providers.set(geminiCliProvider.providerId, geminiCliProvider);
    this.providers.set(copilotCliProvider.providerId, copilotCliProvider);
  }

  /** Register an additional hook provider */
  registerProvider(provider: HookProvider): void {
    this.providers.set(provider.providerId, provider);
    audit.hook("Provider registered", {
      providerId: provider.providerId,
      displayName: provider.displayName,
    });
  }

  /**
   * Install hooks for all enabled integrations.
   * Reads the integrations map from settings to determine which providers are enabled.
   */
  installAll(port: number): void {
    const integrations = settingsManager.get("integrations") ?? {};

    for (const [providerId, provider] of this.providers) {
      const integration = integrations[providerId] as
        | CliIntegrationStatus
        | undefined;

      // Default to enabled for Claude Code (backward compat), disabled for others
      const isEnabled =
        integration?.enabled ?? providerId === CliProvider.ClaudeCode;

      if (!isEnabled) continue;

      try {
        const success = provider.install(port);
        // Update installed status in settings
        const current = settingsManager.get("integrations");
        if (current[providerId]) {
          current[providerId].installed = success;
          settingsManager.set("integrations", current);
        }
        audit.hook("installAll: provider install", {
          providerId,
          success,
          port,
        });
      } catch (err) {
        audit.hook("installAll: provider install failed", {
          providerId,
          error: String(err),
        });
        console.error(
          `[HookManager] Failed to install ${provider.displayName}:`,
          err,
        );
      }
    }
  }

  /** Uninstall hooks for all registered providers */
  uninstallAll(): void {
    for (const [providerId, provider] of this.providers) {
      try {
        const success = provider.uninstall();
        audit.hook("uninstallAll: provider uninstall", {
          providerId,
          success,
        });
      } catch (err) {
        audit.hook("uninstallAll: provider uninstall failed", {
          providerId,
          error: String(err),
        });
        console.error(
          `[HookManager] Failed to uninstall ${provider.displayName}:`,
          err,
        );
      }
    }
  }

  /** Install hooks for a specific provider */
  install(providerId: CliProvider, port: number): boolean {
    const provider = this.providers.get(providerId);
    if (!provider) {
      audit.hook("install: unknown provider", { providerId });
      return false;
    }

    try {
      const success = provider.install(port);
      audit.hook("install: provider", { providerId, success, port });
      return success;
    } catch (err) {
      audit.hook("install: provider failed", {
        providerId,
        error: String(err),
      });
      console.error(
        `[HookManager] Failed to install ${provider.displayName}:`,
        err,
      );
      return false;
    }
  }

  /** Uninstall hooks for a specific provider */
  uninstall(providerId: CliProvider): boolean {
    const provider = this.providers.get(providerId);
    if (!provider) {
      audit.hook("uninstall: unknown provider", { providerId });
      return false;
    }

    try {
      const success = provider.uninstall();
      audit.hook("uninstall: provider", { providerId, success });
      return success;
    } catch (err) {
      audit.hook("uninstall: provider failed", {
        providerId,
        error: String(err),
      });
      console.error(
        `[HookManager] Failed to uninstall ${provider.displayName}:`,
        err,
      );
      return false;
    }
  }

  /** Update the port for all currently installed providers */
  updateAllPorts(port: number): void {
    for (const [providerId, provider] of this.providers) {
      if (provider.isInstalled()) {
        try {
          provider.updatePort(port);
          audit.hook("updateAllPorts: updated", { providerId, port });
        } catch (err) {
          audit.hook("updateAllPorts: failed", {
            providerId,
            error: String(err),
          });
          console.error(
            `[HookManager] Failed to update port for ${provider.displayName}:`,
            err,
          );
        }
      }
    }
  }

  /** Get the status of a specific provider */
  getStatus(providerId: CliProvider): HookProviderStatus | undefined {
    const provider = this.providers.get(providerId);
    return provider?.getStatus();
  }

  /** Get statuses for all registered providers */
  getAllStatuses(): Record<string, HookProviderStatus> {
    const statuses: Record<string, HookProviderStatus> = {};
    for (const [providerId, provider] of this.providers) {
      statuses[providerId] = provider.getStatus();
    }
    return statuses;
  }

  /** Get a specific provider instance */
  getProvider(providerId: CliProvider): HookProvider | undefined {
    return this.providers.get(providerId);
  }

  /**
   * Switch the Claude Code hook runtime (node ↔ powershell).
   * Persists the choice in settings and rewrites settings.json so the
   * new command takes effect for any new Claude Code sessions.
   */
  setClaudeCodeRuntime(runtime: HookRuntime, port: number): boolean {
    settingsManager.set("hookRuntime", runtime);
    const success = claudeCodeProvider.switchRuntime(runtime, port);
    audit.hook("setClaudeCodeRuntime", { runtime, success, port });
    return success;
  }

  /** List all registered providers with their current status */
  listProviders(): ProviderInfo[] {
    const result: ProviderInfo[] = [];
    for (const [id, provider] of this.providers) {
      result.push({
        id,
        name: provider.displayName,
        status: provider.getStatus(),
      });
    }
    return result;
  }
}

export const hookManager = new HookManager();
