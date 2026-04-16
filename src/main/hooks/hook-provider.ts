import { CliProvider } from "../../shared/types";

export interface HookProviderStatus {
  installed: boolean;
  scriptExists: boolean;
  configExists: boolean;
}

export interface HookProvider {
  readonly providerId: CliProvider;
  readonly displayName: string;
  install(port: number): boolean;
  uninstall(): boolean;
  updatePort(port: number): void;
  isInstalled(): boolean;
  reinstall(port: number): boolean;
  getStatus(): HookProviderStatus;
}
