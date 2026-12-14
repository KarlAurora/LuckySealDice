/**
 * Normalize an unknown thrown value into a concise human-readable error message.
 */
export function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
