export interface FallbackProviderCandidate {
  providerId: string;
  locality: "local" | "cloud";
  eligible: boolean;
  consented: boolean;
}

export interface ProviderFallbackBudgetOptions {
  maxAttempts?: number;
  allowLocalFallback: boolean;
  allowCloudFallback: boolean;
}

/** Per-operation attempt budget prevents provider cycles and retry storms. */
export class ProviderFallbackBudget {
  private readonly visited = new Set<string>();
  private readonly maxAttempts: number;

  constructor(private readonly options: ProviderFallbackBudgetOptions) {
    this.maxAttempts = Math.max(1, Math.min(4, options.maxAttempts ?? 2));
  }

  claim(candidate: FallbackProviderCandidate, fallback: boolean): boolean {
    if (!candidate.eligible || this.visited.has(candidate.providerId)) return false;
    if (this.visited.size >= this.maxAttempts) return false;
    if (fallback && candidate.locality === "local" && !this.options.allowLocalFallback)
      return false;
    if (
      fallback &&
      candidate.locality === "cloud" &&
      (!this.options.allowCloudFallback || !candidate.consented)
    ) {
      return false;
    }
    this.visited.add(candidate.providerId);
    return true;
  }

  hasVisited(providerId: string): boolean {
    return this.visited.has(providerId);
  }

  attempts(): number {
    return this.visited.size;
  }

  remaining(): number {
    return Math.max(0, this.maxAttempts - this.visited.size);
  }
}
