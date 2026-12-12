export function storageError(error: unknown): string {
  if (error instanceof Error && error.name === 'QuotaExceededError') {
    return 'Недостаточно места. Удалите ненужные загрузки или освободите память iPhone и повторите попытку.';
  }
  return error instanceof Error ? error.message : String(error);
}
