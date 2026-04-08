import { execSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import { CheckpointInfo } from '../shared/types';

class CheckpointManager {
  createCheckpoint(projectPath: string, projectName: string): CheckpointInfo {
    this.ensureGitRepo(projectPath);

    const timestamp = Date.now();
    const tempIndex = path.join(os.tmpdir(), `notchy-index-${timestamp}`);
    const sanitizedName = projectName.replace(/[^a-zA-Z0-9-_]/g, '_');
    const refName = `refs/notchy/checkpoints/${sanitizedName}/${timestamp}`;

    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    const opts = { cwd: projectPath, encoding: 'utf-8' as const, env };

    try {
      // Add all files to temp index
      execSync('git add -A', opts);

      // Write tree from temp index
      const treeHash = execSync('git write-tree', opts).trim();

      // Create commit object
      const commitHash = execSync(
        `git commit-tree ${treeHash} -m "Notchy checkpoint ${new Date().toISOString()}"`,
        opts
      ).trim();

      // Store as a custom ref
      execSync(`git update-ref ${refName} ${commitHash}`, { cwd: projectPath, encoding: 'utf-8' });

      return {
        id: `${timestamp}`,
        date: new Date(timestamp).toISOString(),
        commitHash,
        formattedDate: new Date(timestamp).toLocaleString(),
      };
    } finally {
      // Clean up temp index
      try {
        require('fs').unlinkSync(tempIndex);
      } catch {
        // Ignore
      }
    }
  }

  listCheckpoints(projectPath: string, projectName: string): CheckpointInfo[] {
    const sanitizedName = projectName.replace(/[^a-zA-Z0-9-_]/g, '_');
    const refPattern = `refs/notchy/checkpoints/${sanitizedName}/`;

    try {
      const output = execSync(
        `git for-each-ref "${refPattern}" --format="%(refname) %(objectname)"`,
        { cwd: projectPath, encoding: 'utf-8' }
      ).trim();

      if (!output) return [];

      return output.split('\n').map((line) => {
        const [refname, commitHash] = line.split(' ');
        const timestamp = parseInt(refname.split('/').pop() || '0', 10);
        return {
          id: `${timestamp}`,
          date: new Date(timestamp).toISOString(),
          commitHash,
          formattedDate: new Date(timestamp).toLocaleString(),
        };
      }).sort((a, b) => parseInt(b.id) - parseInt(a.id));
    } catch {
      return [];
    }
  }

  restoreCheckpoint(commitHash: string, projectPath: string): void {
    this.ensureGitRepo(projectPath);
    execSync(`git checkout ${commitHash} -- .`, { cwd: projectPath, encoding: 'utf-8' });
  }

  clearCheckpoints(projectPath: string, projectName: string): void {
    const checkpoints = this.listCheckpoints(projectPath, projectName);
    const sanitizedName = projectName.replace(/[^a-zA-Z0-9-_]/g, '_');

    for (const cp of checkpoints) {
      const refName = `refs/notchy/checkpoints/${sanitizedName}/${cp.id}`;
      try {
        execSync(`git update-ref -d ${refName}`, { cwd: projectPath, encoding: 'utf-8' });
      } catch {
        // Ref may already be deleted
      }
    }
  }

  private ensureGitRepo(projectPath: string): void {
    try {
      execSync('git rev-parse --git-dir', { cwd: projectPath, encoding: 'utf-8' });
    } catch {
      throw new Error('Not a git repository');
    }
  }
}

export const checkpointManager = new CheckpointManager();
