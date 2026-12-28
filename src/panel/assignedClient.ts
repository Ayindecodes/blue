/** Panel number rows identify the assigned client in more than one shape. */
export function assignedClientId(raw: {
  assigned_client?: { id?: number | string } | number | string | null;
  assigned_client_id?: number | string | null;
}): number {
  const nested = raw.assigned_client;
  if (nested && typeof nested === 'object' && nested.id !== undefined && nested.id !== null && nested.id !== '') {
    const id = Number(nested.id);
    if (Number.isFinite(id) && id > 0) return id;
  }
  if (typeof nested === 'number' || typeof nested === 'string') {
    const id = Number(nested);
    if (Number.isFinite(id) && id > 0) return id;
  }
  if (raw.assigned_client_id !== undefined && raw.assigned_client_id !== null && raw.assigned_client_id !== '') {
    const id = Number(raw.assigned_client_id);
    if (Number.isFinite(id) && id > 0) return id;
  }
  // assigned_client present but without a usable id still means the number is taken.
  if (nested) return -1;
  return 0;
}
