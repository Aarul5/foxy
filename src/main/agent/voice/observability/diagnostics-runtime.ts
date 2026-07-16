import { VoiceDiagnostics } from "./voice-diagnostics";

const diagnostics = new VoiceDiagnostics();

export function getVoiceDiagnostics(): VoiceDiagnostics {
  return diagnostics;
}
