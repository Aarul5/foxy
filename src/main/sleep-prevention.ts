import { powerSaveBlocker } from 'electron';

let blockerId: number | null = null;

export function preventSleep(): void {
  if (blockerId !== null) return;
  blockerId = powerSaveBlocker.start('prevent-app-suspension');
}

export function allowSleep(): void {
  if (blockerId !== null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
  }
}

export function isSleepPrevented(): boolean {
  return blockerId !== null;
}
