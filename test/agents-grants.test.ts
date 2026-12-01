import { describe, expect, it } from 'vitest';
import './setup.js';
import {
  ALL_ON, DEFAULT_ROLE, everyGrant, GRANT_WORDS, GRANTS, isGrant, isMode, isRole, modeOf, MODES, normalizeGrants, ROLE_NAMES, roleOf, ROLES,
} from '../src/agents/grants.js';
import {
  actorOfAgent, agentOfActor, agentPrincipal, may, owner, OWNER_ACTOR, SERVICE_ACTOR, standing,
} from '../src/agents/principal.js';

describe('what an agent may be granted', () => {
  it('is one of eight things, each on one of three rungs', () => {
    expect(GRANTS).toEqual(['triage', 'organize', 'delete', 'send', 'escalate', 'rules', 'settings', 'codes']);
    expect(MODES).toEqual(['off', 'ask', 'on']);
    for (const grant of GRANTS) {
      expect(isGrant(grant)).toBe(true);
      // Each is said to the owner in both of the page's languages.
      expect(GRANT_WORDS[grant].en.trim(), grant).not.toBe('');
      expect(GRANT_WORDS[grant].zh.trim(), grant).not.toBe('');
    }
    for (const mode of MODES) expect(isMode(mode)).toBe(true);
    for (const not of ['read', 'admin', 'agents', 'leash', '', 'Triage', undefined, null, 1, {}]) expect(isGrant(not), String(not)).toBe(false);
    for (const not of ['yes', 'ON', '', true, 1, undefined]) expect(isMode(not), String(not)).toBe(false);
  });

  it('names no grant for the leash: who the agents are and what each may do cannot be granted', () => {
    for (const grant of GRANTS) expect(grant).not.toMatch(/agent|grant|leash|password|owner/);
    // What the settings grant says of itself, so nobody reads more into it.
    expect(GRANT_WORDS.settings.en).toContain('Never the agents, their grants or your password');
  });
});

describe('grants as they are kept', () => {
  it('keeps only known names on known rungs, and leaves off unwritten', () => {
    expect(normalizeGrants({ triage: 'on', send: 'ask', delete: 'off', organize: 'sometimes', admin: 'on', Triage: 'on' }))
      .toEqual({ triage: 'on', send: 'ask' });
    expect(normalizeGrants({})).toEqual({});
    // Nothing that is not an object of them is any grant at all.
    for (const raw of [undefined, null, 'on', 7, true, ['triage'], [['triage', 'on']]]) expect(normalizeGrants(raw), JSON.stringify(raw)).toEqual({});
    // What is inherited is not what was written.
    expect(normalizeGrants(Object.create({ send: 'on' }))).toEqual({});
  });

  it('gives codes no middle rung: there is nothing to carry out later about having seen one', () => {
    expect(normalizeGrants({ codes: 'ask' })).toEqual({});
    expect(normalizeGrants({ codes: 'on' })).toEqual({ codes: 'on' });
    expect(normalizeGrants({ codes: 'off', triage: 'ask' })).toEqual({ triage: 'ask' });
  });

  it('reads every grant with its rung, the ones not written included', () => {
    expect(everyGrant({ triage: 'on', send: 'ask' })).toEqual({
      triage: 'on', organize: 'off', delete: 'off', send: 'ask', escalate: 'off', rules: 'off', settings: 'off', codes: 'off',
    });
    expect(Object.keys(everyGrant({}))).toEqual([...GRANTS]);
    expect(Object.values(everyGrant({}))).toEqual(Array<string>(8).fill('off'));
    expect(modeOf({ send: 'ask' }, 'send')).toBe('ask');
    expect(modeOf({ send: 'ask' }, 'delete')).toBe('off');
    expect(ALL_ON).toEqual(Object.fromEntries(GRANTS.map((grant) => [grant, 'on'])));
  });
});

describe('roles', () => {
  it('are four ways of writing grants, none of which gives the settings or the codes', () => {
    expect(ROLE_NAMES).toEqual(['operator', 'assistant', 'apprentice', 'observer']);
    // Runs the mailbox: everything about mail stands.
    expect(everyGrant(ROLES.operator)).toEqual({
      triage: 'on', organize: 'on', delete: 'on', send: 'on', escalate: 'on', rules: 'on', settings: 'off', codes: 'off',
    });
    // Keeps the queue and tidies; asks before anything leaves the mailbox or changes how mail is judged.
    expect(everyGrant(ROLES.assistant)).toEqual({
      triage: 'on', organize: 'on', delete: 'ask', send: 'ask', escalate: 'on', rules: 'ask', settings: 'off', codes: 'off',
    });
    // On trial: nothing it does stands until the owner says so.
    expect(everyGrant(ROLES.apprentice)).toEqual({
      triage: 'ask', organize: 'ask', delete: 'ask', send: 'ask', escalate: 'ask', rules: 'ask', settings: 'off', codes: 'off',
    });
    // Reads, and proposes nothing either: it is granted nothing.
    expect(everyGrant(ROLES.observer)).toEqual(everyGrant({}));
    for (const role of ROLE_NAMES) {
      expect(isRole(role)).toBe(true);
      expect(everyGrant(ROLES[role]).settings, role).toBe('off');
      expect(everyGrant(ROLES[role]).codes, role).toBe('off');
    }
    // What an agent is made as when nobody says: useful at once, and asks before it speaks for the owner.
    expect(DEFAULT_ROLE).toBe('assistant');
    for (const not of ['admin', 'owner', 'Operator', '', 'toString', 'constructor', '__proto__', undefined, 3]) expect(isRole(not), String(not)).toBe(false);
  });

  it('are recognised from grants that are exactly one\'s, however those were written', () => {
    for (const role of ROLE_NAMES) expect(roleOf(ROLES[role]), role).toBe(role);
    expect(roleOf({})).toBe('observer');
    // Written out in full, off included, it is the same role.
    expect(roleOf(everyGrant(ROLES.assistant))).toBe('assistant');
    expect(roleOf({ ...ROLES.operator, settings: 'off', codes: 'off' })).toBe('operator');
    // A rung that is not one, or a name that is not a grant, is not written at all.
    expect(roleOf({ ...ROLES.apprentice, codes: 'ask' } as never)).toBe('apprentice');
    expect(roleOf({ ...ROLES.observer, admin: 'on' } as never)).toBe('observer');
  });

  it('call any other mix the owner\'s own', () => {
    expect(roleOf({ ...ROLES.operator, settings: 'on' })).toBe('custom');
    expect(roleOf({ ...ROLES.assistant, send: 'on' })).toBe('custom');
    expect(roleOf({ ...ROLES.assistant, escalate: 'off' })).toBe('custom');
    expect(roleOf({ codes: 'on' })).toBe('custom');
    expect(roleOf({ triage: 'on' })).toBe('custom');
  });
});

describe('who is asking', () => {
  it('is the owner, who stands on on for everything', () => {
    const me = owner();
    expect(me).toEqual({ kind: 'owner', name: 'owner', actor: 'owner', grants: ALL_ON, via: 'page' });
    expect(owner('cli').via).toBe('cli');
    for (const grant of GRANTS) {
      expect(standing(me, grant)).toBe('on');
      expect(may(me, grant)).toBe(true);
    }
    // Whatever its grants were written as: an owner is not held to them.
    expect(standing({ ...me, grants: {} }, 'send')).toBe('on');
    expect(OWNER_ACTOR).toBe('owner');
    expect(SERVICE_ACTOR).toBe('mailsift');
  });

  it('or an agent, named by its token, which stands where each grant was put', () => {
    const hermes = agentPrincipal('hermes', { triage: 'on', send: 'ask' });
    expect(hermes).toEqual({ kind: 'agent', name: 'hermes', actor: 'agent:hermes', grants: { triage: 'on', send: 'ask' }, via: 'mcp' });
    expect(agentPrincipal('hermes', {}, 'http').via).toBe('http');
    expect(standing(hermes, 'triage')).toBe('on');
    expect(standing(hermes, 'send')).toBe('ask');
    expect(standing(hermes, 'delete')).toBe('off');
    // Only what stands is something it may do by itself.
    expect(may(hermes, 'triage')).toBe(true);
    expect(may(hermes, 'send')).toBe(false);
    expect(may(hermes, 'delete')).toBe(false);
  });

  it('is written in the ledger as owner, agent:<name> or mailsift, and read back from it', () => {
    expect(actorOfAgent('hermes')).toBe('agent:hermes');
    expect(agentOfActor('agent:hermes')).toBe('hermes');
    expect(agentOfActor('agent:night-shift_2')).toBe('night-shift_2');
    for (const actor of ['owner', 'mailsift', 'hermes', '', null, undefined]) expect(agentOfActor(actor), String(actor)).toBeUndefined();
    // No agent can be named so that its work reads as the owner's or the service's: see the registry's names.
    expect(agentOfActor(actorOfAgent('owner'))).toBe('owner');
    expect(actorOfAgent('owner')).not.toBe(OWNER_ACTOR);
  });
});
