/**
 * Two small facts operations are described by, needed on both sides of the
 * gate: what a call was about (for the audit and the ledger) and this
 * server's clock (for answers an agent can repeat to the owner).
 *
 * They live in a leaf module so neither the gate nor the work operations
 * import the catalogue for them: buildCatalogue is the catalogue's own
 * business, and importing it from here would close a cycle
 * (catalogue → work → gate → catalogue) that only worked by hoisting luck.
 */

/** Keep audit targets useful without recording arbitrary tool arguments. */
export function auditTarget(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const target: Record<string, string> = {};
  // What was asked of the message as well as which one: done or put back, and the label a judgement was given.
  // For a mailbox, a device or a token: which one, and for a token which of the three.
  for (const key of ['account', 'folder', 'messageId', 'partId', 'deadKey', 'action', 'destination', 'until', 'label', 'id', 'kind']) {
    const raw = input[key];
    if (typeof raw === 'string' && raw.trim()) target[key] = raw.trim().slice(0, 500);
  }
  if (typeof input['handled'] === 'boolean') target['handled'] = String(input['handled']);
  // Which settings a call names, never what it would set them to: what an owner asking who changed
  // a setting needs, and all that can be said of it without a value, which may be a secret.
  const values = input['values'];
  if (values && typeof values === 'object' && !Array.isArray(values)) {
    const keys = Object.keys(values as Record<string, unknown>).slice(0, 60).join(',');
    if (keys) target['settings'] = keys.slice(0, 500);
  }
  return Object.keys(target).length ? JSON.stringify(target) : undefined;
}

/** This server's time zone and its offset at a moment, as +08:00. */
export function serverZone(at = new Date()): { name: string; offset: string } {
  const minutes = -at.getTimezoneOffset();
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  let name = '';
  try { name = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''; } catch { /* no Intl zone data */ }
  return { name: name || `UTC${offset}`, offset };
}
