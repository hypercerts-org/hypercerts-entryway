export interface HandleDomainUsageResult {
  /** Accounts that use the domain. */
  total: number;
  /** The PDSes they are on, sorted. */
  hostIds: string[];
  /** Their handles when fewer than `listBelow` accounts use the domain. */
  handles: string[];
}

export interface HandleDomainUsage {
  /**
   * Accounts that are not `deleted` or `departed` and hold or have claimed a
   * handle of exactly one label under `domain`, such as `.users.example.org`.
   */
  read(domain: string, listBelow: number): Promise<HandleDomainUsageResult>;
}
