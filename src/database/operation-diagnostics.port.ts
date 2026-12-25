/** Focused read-only persistence port for operator diagnostics and recovery
 * status routes (`/_operations/pending`, `/_operations/status`,
 * `/_operations/account-diagnostics`). */
export interface OperationDiagnosticsPort {
  pendingDiagnostics(options?: { limit?: number }): Promise<unknown>;
  pendingOperationForResource(resource: string): Promise<unknown>;
  accountCustodyDiagnostics(
    did: string,
    operatorRotationKeys: readonly string[],
  ): Promise<Record<string, unknown>>;
}
