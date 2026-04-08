import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface VSCodeProject {
  name: string;
  path: string;
}

class VSCodeDetector {
  detectProjects(): VSCodeProject[] {
    try {
      return this.detectFromWindowTitles();
    } catch {
      return this.detectFromStorage();
    }
  }

  private detectFromWindowTitles(): VSCodeProject[] {
    const projects: VSCodeProject[] = [];

    try {
      const output = execSync(
        'powershell -NoProfile -Command "Get-Process code -ErrorAction SilentlyContinue | ForEach-Object { $_.MainWindowTitle }"',
        { encoding: 'utf-8', timeout: 5000 }
      ).trim();

      if (!output) return [];

      const lines = output.split('\n').filter(Boolean);
      for (const title of lines) {
        const parsed = this.parseWindowTitle(title.trim());
        if (parsed) projects.push(parsed);
      }
    } catch {
      // VS Code not running or powershell error
    }

    // Deduplicate by path
    const seen = new Set<string>();
    return projects.filter((p) => {
      if (seen.has(p.path)) return false;
      seen.add(p.path);
      return true;
    });
  }

  private parseWindowTitle(title: string): VSCodeProject | null {
    // VS Code title format: "filename - FolderName - Visual Studio Code"
    // or: "FolderName - Visual Studio Code"
    if (!title.includes('Visual Studio Code')) return null;

    const parts = title.split(/\s[-–—]\s/);
    if (parts.length < 2) return null;

    // The folder name is typically the second-to-last segment
    const folderName = parts.length >= 3 ? parts[parts.length - 2] : parts[0];
    if (!folderName || folderName === 'Visual Studio Code') return null;

    // Try to find the actual path from VS Code's recent storage
    const resolvedPath = this.resolveProjectPath(folderName);
    if (resolvedPath) {
      return { name: folderName, path: resolvedPath };
    }

    return null;
  }

  private resolveProjectPath(folderName: string): string | null {
    // Check VS Code's state storage for recently opened paths
    const storagePath = path.join(
      os.homedir(),
      'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'storage.json'
    );

    try {
      if (!fs.existsSync(storagePath)) return null;
      const data = JSON.parse(fs.readFileSync(storagePath, 'utf-8'));

      // Check recently opened folders/workspaces
      const entries: string[] = [];

      // profileAssociations.workspaces and window.openedPathsList.entries
      if (data?.openedPathsList?.entries) {
        for (const entry of data.openedPathsList.entries) {
          if (entry.folderUri) entries.push(entry.folderUri);
          if (entry.workspace?.configPath) entries.push(entry.workspace.configPath);
        }
      }

      for (const uri of entries) {
        const decodedPath = this.uriToPath(uri);
        if (decodedPath && path.basename(decodedPath) === folderName) {
          return decodedPath;
        }
      }
    } catch {
      // Storage parse error
    }

    return null;
  }

  private detectFromStorage(): VSCodeProject[] {
    const storagePath = path.join(
      os.homedir(),
      'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'storage.json'
    );

    try {
      if (!fs.existsSync(storagePath)) return [];
      const data = JSON.parse(fs.readFileSync(storagePath, 'utf-8'));
      const projects: VSCodeProject[] = [];

      if (data?.openedPathsList?.entries) {
        for (const entry of data.openedPathsList.entries.slice(0, 10)) {
          const uri = entry.folderUri || entry.workspace?.configPath;
          if (!uri) continue;
          const resolvedPath = this.uriToPath(uri);
          if (resolvedPath && fs.existsSync(resolvedPath)) {
            projects.push({
              name: path.basename(resolvedPath),
              path: resolvedPath,
            });
          }
        }
      }

      return projects;
    } catch {
      return [];
    }
  }

  private uriToPath(uri: string): string | null {
    try {
      if (uri.startsWith('file:///')) {
        const decoded = decodeURIComponent(uri.slice(8));
        // Normalize Windows path
        return decoded.replace(/\//g, '\\');
      }
      return null;
    } catch {
      return null;
    }
  }
}

export const vscodeDetector = new VSCodeDetector();
