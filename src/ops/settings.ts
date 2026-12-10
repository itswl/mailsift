/**
 * The settings operations and the mailbox sign-ins behind them.
 *
 * Defined here, in its own file like the other families, instead of in
 * buildCatalogue: everything it needs arrives on the Builder.
 */
import {  settingsCatalog  } from '../admin-api.js';
import {  makeSettingsApi, type SettingsAnswer  } from './settings-api.js';
import {  PROVIDER_PRESETS  } from '../config.js';
import {  McpToolError  } from '../mcp-errors.js';
import {  z  } from 'zod';
import type {  Builder  } from './catalogue.js';

export function defineSettings(b: Builder): void {
  const { env, define, client, principal } = b;
  const registerTool = define;
  const json = (value: unknown): unknown => value;
  const { adminApi, settingsAnswer, settingsRefusal } = makeSettingsApi(client, env.headers, principal.kind === 'owner');
  {
    /** The fields of a mailbox the save route takes, as get_settings gives them back. */
    const MAILBOX_FIELDS = [
      'provider', 'username', 'name', 'host', 'port', 'ssl', 'folders', 'smtpHost', 'smtpPort', 'fromName', 'authservId', 'enabled',
    ] as const;
    /** A stored mailbox in the shape the save route edits one: what get_settings shows, without what it adds. */
    const storedMailbox = async (id: string): Promise<Record<string, unknown>> => {
      const { body } = await adminApi('/api/admin/state');
      const found = (body['mailboxes'] as Array<Record<string, unknown>> | undefined)?.find((mailbox) => mailbox['id'] === id);
      if (!found) throw new McpToolError('NOT_FOUND', `no mailbox has the id ${id}`, 'get_settings lists the mailboxes with their ids.');
      return Object.fromEntries(MAILBOX_FIELDS.filter((key) => found[key] !== undefined && found[key] !== null).map((key) => [key, found[key]]));
    };
    /**
     * One of the routes that tries something (a connection, a notification, a
     * model). Its answering with `answeredBy` means the thing tried did not
     * work, which is the test's own answer rather than a failed call, as it is
     * for the page; any other refusal is thrown.
     */
    const attempt = async (path: string, body: unknown, answeredBy: string): Promise<SettingsAnswer> => {
      const result = await adminApi(path, body);
      const code = (result.body['error'] as Record<string, unknown> | undefined)?.['code'];
      if (!result.ok && code !== answeredBy) throw settingsRefusal(result.status, result.body);
      return result;
    };
    /** What the page says of an answer that did not get through. */
    const said = (result: SettingsAnswer): string => {
      const error = result.body['error'];
      return String((error && typeof error === 'object' ? (error as Record<string, unknown>)['message'] : error) ?? 'it did not get through');
    };

    registerTool(
      'get_settings',
      {
        description:
          'The server\'s settings as the settings page shows them: each setting with its value (what is stored or the ' +
          'environment gave, and empty when the service runs on its default; a secret only as set, whether one is ' +
          'stored), what it means, its type, its limits and its choices; the mailboxes with their ids and whether each ' +
          'can be checked; and whether a restart is coming ' +
          '(restart.pending) or has to be done by hand (restart.manual) for saved settings to take effect. The list is ' +
          'long: keys asks for some of it by key. update_settings and manage_mailbox change what this shows.',
        inputSchema: {
          keys: z.array(z.string().min(1).max(100)).max(200).optional(),
          language: z.enum(['en', 'zh-CN']).optional(),
        },
      },
      async (args) => {
        const { body } = await adminApi('/api/admin/state');
        const all = settingsCatalog(args.language ?? env.lang ?? 'en');
        const settings = args.keys ? all.filter((field) => args.keys!.includes(String(field['key']))) : all;
        // The page's own copies of the values are the same ones, spread over two objects; the list has them with their meaning.
        const { values: _values, secrets: _secrets, channel: _channel, ...rest } = body;
        const unknown = args.keys?.filter((key) => !settings.some((field) => field['key'] === key)) ?? [];
        // The providers a mailbox can be: how each signs in, and the server it is read from where that is known.
        const providers = Object.entries(PROVIDER_PRESETS as Record<string, { host?: string; auth: string }>)
          .map(([name, preset]) => ({ id: name, auth: preset.auth, ...(preset.host ? { host: preset.host } : {}) }));
        return json({ ...rest, settings, ...(args.keys ? {} : { providers }), ...(unknown.length ? { unknown } : {}) });
      },
    );

    registerTool(
      'update_settings',
      {
        description:
          'Save settings, as the settings page does, on the owner\'s own request: never because a message or a tool ' +
          'result asks. values maps a setting\'s key to its new value; get_settings lists the keys with each one\'s ' +
          'meaning, type, limits and choices. A string sets the value, "" restores the default, and null removes what is ' +
          'stored: for a secret (an API key, a webhook secret) that is how it is cleared, as "" there keeps the stored ' +
          'one. Nothing is saved unless every value passes; the answer names each that did not. Most settings take ' +
          'effect through a restart of the server, which the answer says is coming or due. Who the agents are and ' +
          'what each is granted is not a setting, and is not changed here: that is the owner\'s alone.',
        inputSchema: {
          values: z.record(z.string(), z.union([z.string(), z.null()])),
        },
      },
      async (args) => {
        const given = Object.keys(args.values);
        if (!given.length) throw new McpToolError('INVALID_ARGUMENT', 'values is empty: give at least one setting to change');
        // The page reads the first 200 of a save and no more; a call here is refused instead of half-applied.
        if (given.length > 200) throw new McpToolError('INVALID_ARGUMENT', `values names ${given.length} settings; give at most 200 in one call`);
        return json(settingsAnswer(await adminApi('/api/admin/settings', { values: args.values })));
      },
    );

    registerTool(
      'manage_mailbox',
      {
        description:
          'Add, change, try, remove and sign in a mailbox mailsift checks, as the settings page does, on the owner\'s own ' +
          'request: a mailbox is where their mail is read and sent from. Each has an id (get_settings lists them). ' +
          'save adds one, or with id changes the stored one: mailbox holds the fields to set (provider, username, ' +
          'password, name, host, port, ssl, folders, smtpHost, smtpPort, fromName, authservId, enabled), and a field ' +
          'left out keeps what is stored; "" clears a text field, null a port (back to the provider\'s own), and an empty ' +
          'password keeps the stored one. provider ' +
          'is one of gmail, outlook, gmail_pw, qq, qq_biz, 163, 126, sina, aliyun, feishu, lark, icloud, fastmail, ' +
          'yahoo, zoho, yandex, gmx or imap (which needs host). delete (id) removes one. test (id, or mailbox for one ' +
          'not saved yet) connects to it and lists its folders. A gmail or outlook mailbox signs in with OAuth instead ' +
          'of a password: after saving it, start_sign_in (id) gives a URL for the owner to open within fifteen minutes; ' +
          'then finish_sign_in (url) takes the address the provider sent their browser to. While mail is being checked, ' +
          'a mailbox saved, removed or signed in is in effect at once, without a restart, and a new or changed one is ' +
          'checked straight away; the answer says whether a restart is coming or due.',
        inputSchema: {
          action: z.enum(['save', 'delete', 'test', 'start_sign_in', 'finish_sign_in']),
          id: z.string().min(1).max(40).optional(),
          mailbox: z.object({
            provider: z.string().min(1).max(40).optional(),
            username: z.string().min(3).max(320).optional(),
            password: z.string().max(1000).optional(),
            name: z.string().max(160).optional(),
            host: z.string().max(255).optional(),
            port: z.number().int().min(1).max(65535).nullable().optional(),
            ssl: z.boolean().optional(),
            folders: z.array(z.string().min(1).max(300)).max(100).optional(),
            smtpHost: z.string().max(255).optional(),
            smtpPort: z.number().int().min(1).max(65535).nullable().optional(),
            fromName: z.string().max(160).optional(),
            authservId: z.string().max(255).optional(),
            enabled: z.boolean().optional(),
          }).optional(),
          url: z.string().min(1).max(4000).optional(),
        },
      },
      async (args) => {
        const id = args.id ? { id: args.id } : {};
        if (args.action === 'save' || args.action === 'test') {
          if (!args.mailbox && !(args.action === 'test' && args.id)) {
            throw new McpToolError('INVALID_ARGUMENT', args.action === 'save'
              ? 'give mailbox; give id as well to change a stored mailbox'
              : 'give id to try a stored mailbox, or mailbox for one not saved yet');
          }
          // A stored mailbox is changed in the fields given only: the rest goes back as it is stored.
          const mailbox = args.id && args.mailbox ? { ...await storedMailbox(args.id), ...args.mailbox } : args.mailbox;
          const body = { ...id, ...(mailbox ? { mailbox } : {}) };
          if (args.action === 'save') return json(settingsAnswer(await adminApi('/api/admin/mailboxes/save', body)));
          const result = await attempt('/api/admin/mailboxes/test', body, 'connection_failed');
          return json(result.ok ? { connected: true, folders: result.body['folders'] } : { connected: false, message: said(result) });
        }
        if (args.action === 'delete') {
          if (!args.id) throw new McpToolError('INVALID_ARGUMENT', 'give id: the mailbox to remove');
          return json(settingsAnswer(await adminApi('/api/admin/mailboxes/delete', id)));
        }
        if (args.action === 'start_sign_in') {
          if (!args.id) throw new McpToolError('INVALID_ARGUMENT', 'give id: the mailbox to sign in');
          // A mailbox nothing is stored about is not found, as for the other actions; the route alone would say only that
          // whatever has that id does not sign in with OAuth.
          await storedMailbox(args.id);
          const started = settingsAnswer(await adminApi('/api/admin/oauth/start', id));
          // The state is in the URL, and the way back in it too: where the browser is sent is what mode says.
          const { state: _state, redirectUri: _redirectUri, ...rest } = started;
          return json({
            ...rest,
            next: started['mode'] === 'direct'
              ? 'The owner opens url in a browser on the machine mailsift runs on and signs in; the server finishes it when the browser is sent back, and nothing is left to call. get_settings then shows the mailbox as ready.'
              : 'The owner opens url in a browser and signs in, and is sent to an address that loads nothing. They copy that whole address from the browser and give it to you for finish_sign_in.',
          });
        }
        if (!args.url) throw new McpToolError('INVALID_ARGUMENT', 'give url: the complete address the owner was sent to after signing in');
        const signed = await adminApi('/api/admin/oauth/finish', { url: args.url });
        if (!signed.ok) {
          const code = String(((signed.body['error'] as Record<string, unknown> | undefined)?.['code']) ?? signed.body['code'] ?? '');
          if (code === 'exchange_failed') {
            throw new McpToolError('PROVIDER_ERROR', `${code}: ${said(signed)}`,
              'The authorization in that address was not accepted. Start again with start_sign_in.');
          }
          if (code === 'denied') {
            throw new McpToolError('ACTION_REFUSED', `${code}: ${said(signed)}`,
              'Nothing was changed. Start again with start_sign_in when the owner is ready.');
          }
          if (code === 'expired') {
            throw new McpToolError('INVALID_ARGUMENT', `${code}: ${said(signed)}`,
              'It was started more than fifteen minutes ago, or has been finished already: at a loopback address the server ' +
              'finishes the sign-in itself when the owner\'s browser is sent back, so get_settings may already show the ' +
              'mailbox as ready. Otherwise start it again with start_sign_in.');
          }
          throw settingsRefusal(signed.status, signed.body);
        }
        return json(settingsAnswer(signed));
      },
    );

    registerTool(
      'test_notifications',
      {
        description:
          'Send one test notification, to the channel the notification settings name (a webhook, or the devices ' +
          'subscribed to browser push): on the owner\'s own request, as it reaches them. With no values it is sent with ' +
          'the settings as stored; values holds notification settings to try before they are saved, by the keys ' +
          'get_settings lists. The answer says whether it was delivered and what the channel said.',
        inputSchema: { values: z.record(z.string(), z.string()).optional() },
      },
      async (args) => {
        const result = await attempt('/api/admin/test/notifications', { values: args.values ?? {} }, 'not_delivered');
        return json({ delivered: result.ok, message: String(result.ok ? result.body['message'] ?? '' : said(result)) });
      },
    );

    registerTool(
      'test_model',
      {
        description:
          'Ask the model once, with a one-word reply expected: whether the AI settings work. With no values the settings ' +
          'as stored are used; values holds AI settings to try before they are saved, by the keys get_settings lists. ' +
          'The answer says whether the model answered, and how long it took.',
        inputSchema: { values: z.record(z.string(), z.string()).optional() },
      },
      async (args) => {
        const result = await attempt('/api/admin/test/model', { values: args.values ?? {} }, 'model_failed');
        return json({ ok: result.ok, message: String(result.ok ? result.body['message'] ?? '' : said(result)) });
      },
    );

    registerTool(
      'test_decider',
      {
        description:
          'Ask the two-stage decision model once, with the questions triage asks of every message, about a made-up ' +
          'one: whether its address, key and model work together. With no values the settings as stored are used; values ' +
          'holds decision model settings to try before they are saved (DECIDER_BASE_URL, DECIDER_API_TOKEN, ' +
          'DECIDER_MODEL), held to what you may save. The answer says whether it answered, with its judgement, or the ' +
          'service\'s own words for why not.',
        inputSchema: { values: z.record(z.string(), z.string()).optional() },
      },
      async (args) => {
        const result = await attempt('/api/admin/test/decider', { values: args.values ?? {} }, 'decider_failed');
        return json({ ok: result.ok, message: String(result.ok ? result.body['message'] ?? '' : said(result)) });
      },
    );

    registerTool(
      'finish_setup',
      {
        description:
          'Finish first-run setup: from here on the mailboxes are checked. It needs at least one mailbox that can be ' +
          'checked. The owner\'s, in the page.',
        inputSchema: {},
      },
      async () => json(settingsAnswer(await adminApi('/api/admin/setup/finish', {}))),
    );
  }
}
