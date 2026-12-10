/**
 * The settings API as the settings and rules operations call it, for one
 * caller: every call charged to the caller, with one implementation (the
 * page's own routes in admin-api.ts), so each check and each save has one.
 */
import type {  IncomingHttpHeaders  } from 'node:http';
import {  callAdmin  } from '../admin-api.js';
import {  TRIAGE_RULE_KEYS  } from '../settings-catalog.js';
import {  restartState  } from '../services/runtime-control.js';
import {  McpToolError  } from '../mcp-errors.js';
import type {  WebResponse  } from '../web-http.js';

/** One answer of the settings API, read as the page reads it. */
export interface SettingsAnswer { ok: boolean; status: number; body: Record<string, unknown> };

export function makeSettingsApi(client: string, headers: IncomingHttpHeaders | undefined, isOwner: boolean) {
  /**
   * The settings, run for this caller by the action layer behind them
   * (admin-api.ts), so that each check and each save has the one
   * implementation. The gate has settled who may ask. These two say how far
   * the call reaches: everything but claiming the server, or, for the rules
   * that decide mail without a model, those four settings and nothing else.
   * Both are charged to the caller, for the rate limits the layer keeps.
   */
  const ofThisCaller = { client, ...(headers ? { headers } : {}) };
  const read = async (call: Promise<WebResponse>): Promise<SettingsAnswer> => {
    const answer = await call;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(answer.body)) as Record<string, unknown>;
    } catch {
      // Not JSON: the status alone speaks.
    }
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, body };
  };
  const adminApi = (path: string, body?: unknown): Promise<SettingsAnswer> =>
    read(callAdmin(path, body, { ...ofThisCaller, adminByToken: true, ...(isOwner ? {} : { agent: true }) }));
  const rulesApi = (body: unknown): Promise<SettingsAnswer> =>
    read(callAdmin('/api/admin/settings', body, { ...ofThisCaller, scope: TRIAGE_RULE_KEYS }));
  /**
   * What became of a saved change, in words the caller can pass on. The page
   * shows the same state as a notice; a restart is how most settings take
   * effect, and only under a supervisor does it happen by itself.
   */
  const appliedWords = (applied: unknown): string => {
    const mine = applied === 'scheduled'
      ? 'The server restarts in a moment to put the change into effect; until then it still runs on the old settings.'
      : applied === 'manual'
        ? 'Saved, but nothing restarts this server by itself: mailsift has to be restarted by hand for the change to take effect.'
        : 'In effect now.';
    // A save that changes nothing the process reads says so, and must not hide an earlier one that does.
    // A restart that is coming applies that earlier one with it, so then there is nothing more to say.
    return applied === 'none' && restartState().manual ? `${mine} An earlier change still waits for mailsift to be restarted by hand.` : mine;
  };
  /** Why the settings API refused a call, under the nearest of this server's error codes. */
  const settingsRefusal = (status: number, body: Record<string, unknown>): McpToolError => {
    const errObj = body['error'] && typeof body['error'] === 'object' ? body['error'] as Record<string, unknown> : {};
    const code = String(errObj['code'] ?? body['code'] ?? '');
    const said = `${code || status}: ${String(errObj['message'] ?? (typeof body['error'] === 'string' ? body['error'] : 'the request failed'))}`;
    const errors = errObj['errors'] ?? body['errors'];
    const problems = errors && typeof errors === 'object'
      ? Object.entries(errors as Record<string, unknown>).filter((pair): pair is [string, string] => typeof pair[1] === 'string')
      : [];
    const detail = problems.length ? `${said} (${problems.map(([key, message]) => `${key}: ${message}`).join('; ')})` : said;
    // A current password that is not the right one is an argument that is not the right one.
    if (status === 400 || (status === 401 && code === 'not_accepted')) {
      if (code === 'bad_json') {
        return new McpToolError('INVALID_ARGUMENT', detail,
          'What was sent was not read as one JSON object under 64 KiB. Send less in one call: fewer settings, or shorter values.');
      }
      return new McpToolError('INVALID_ARGUMENT', detail, code === 'not_accepted'
        ? 'The current password is not the one given. Ask the owner for it; nothing was changed.'
        : 'Correct what the message names and call again. Nothing was saved.');
    }
    if (status === 404) return new McpToolError('NOT_FOUND', detail, 'get_settings lists the mailboxes with their ids.');
    if (status === 401) return new McpToolError('WRITE_DISABLED', detail);
    if (status === 409) return new McpToolError('ACTION_REFUSED', detail, 'The message says what stands in the way. Nothing was saved.');
    if (status === 429) return new McpToolError('ACTION_REFUSED', detail, 'Too many attempts. Wait a minute, then call again.');
    return new McpToolError('PROVIDER_ERROR', detail, 'The settings could not be read or saved. The server log says more.');
  };
  /**
   * The settings API's answer as a tool's. What worked is its JSON, without
   * the whole state the page is handed to redraw itself with (get_settings
   * gives that) and with `applied` in words beside it. What did not work is
   * said in the page's own code and words, each setting's problem included,
   * under the nearest of this server's error codes.
   */
  const settingsAnswer = ({ ok, status, body }: SettingsAnswer): Record<string, unknown> => {
    if (!ok) throw settingsRefusal(status, body);
    const { state: _state, ...rest } = body;
    const applied = rest['applied'];
    return applied === undefined ? rest : { ...rest, restart: appliedWords(applied) };
  };
  return { read, adminApi, rulesApi, settingsAnswer, settingsRefusal };
}
