import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import './setup.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import { GRANTS } from '../src/agents/grants.js';
import { MCP_ERROR_CODES } from '../src/mcp-errors.js';
import { CATCH_UP, REVIEW_TRIAGE, WHY_NOT_NOTIFIED, WORK_THE_QUEUE } from '../src/mcp-prompts.js';
import { STANDING } from '../src/ops/standing.js';
import { SETTING_FIELDS } from '../src/settings-catalog.js';
import { attachmentLimitBytes } from '../src/smtp.js';

/**
 * What the documents promise, held to what the code does.
 *
 * An owner decides what to grant an agent, and a model decides what to do,
 * from these words; a sentence that contradicts the behaviour, or itself,
 * misleads both. The checks below hold a sentence of README*.md, docs/*.md or
 * the skill to the code, and the lists the documents keep (the operations,
 * the grants, the error codes, the prompts, the agents' settings) to the
 * lists the code keeps, so that one added there is not missing here.
 */
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** Text as a reader takes it in: comment markers and line breaks gone, one space between words. */
const prose = (text: string): string => text.replace(/^[ \t]*(?:#|\*|\/\*\*|\*\/)[ \t]?/gm, '').replace(/\s+/g, ' ');

describe('the size of a letter', () => {
  /** What a file says providers take, held to the default limit's files in base64, as the message travels. */
  function saysWhatTheDefaultIsWithin(path: string): void {
    const travelling = Math.ceil(attachmentLimitBytes() / 3) * 4;
    const text = prose(read(path));
    expect(text, path).not.toMatch(/refuse a message (?:over a size of their own, commonly )?(?:of )?about 25 MB as it travels/);
    const said = /25 MB of files on a message[^.]*?about (\d+) MB as (?:it|the message) travels/.exec(text);
    expect(said, path).not.toBeNull();
    expect(Number(said![1]) * 1_000_000, path).toBeGreaterThanOrEqual(travelling);
  }

  it('says what providers take in a way the default limit is within, where the limit is defined', () => {
    saysWhatTheDefaultIsWithin('src/smtp.ts');
  });

  it('says what providers take in a way the default limit is within, in docs/configuration.md', () => {
    saysWhatTheDefaultIsWithin('docs/configuration.md');
  });
});

describe('the agents, as the documents name them', () => {
  const agents = read('docs/agent-model.md');

  it('names every operation of the catalogue in docs/agent-model.md, each with its grant', () => {
    for (const name of Object.keys(STANDING)) {
      expect(agents, name).toContain(`| \`${name}\` |`);
    }
  });

  it('names every grant in docs/agent-model.md', () => {
    for (const grant of GRANTS) {
      expect(agents, grant).toContain(`| \`${grant}\` |`);
    }
  });

  it('is linked from both READMEs', () => {
    expect(read('README.md')).toContain('](docs/agent-model.md)');
    expect(read('README.zh-CN.md')).toContain('](docs/agent-model.md)');
  });

  it('describes in docs/configuration.md every setting of the agents section', () => {
    const config = read('docs/configuration.md');
    const keys = SETTING_FIELDS.filter((field) => field.section === 'agents').map((field) => field.key);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(config, key).toContain(`\`${key}\``);
  });

  it('names every error code and every prompt in docs/mcp.md', () => {
    const mcp = read('docs/mcp.md');
    for (const code of MCP_ERROR_CODES) expect(mcp, code).toContain(`| \`${code}\` |`);
    for (const prompt of [WORK_THE_QUEUE, CATCH_UP, WHY_NOT_NOTIFIED, REVIEW_TRIAGE]) expect(mcp, prompt).toContain(`| \`${prompt}\` |`);
  });

  it('says what a grant on ask does, the same way in the model, the door and the skill', () => {
    const agentsProse = prose(agents);
    const mcp = prose(read('docs/mcp.md'));
    const skill = prose(read('.agents/skills/mailsift/SKILL.md'));
    expect(agentsProse).toContain('When an agent calls an operation whose grant stands on Ask me, nothing is done.');
    expect(mcp).toContain('One on Ask me does not run: it is kept as a proposal');
    expect(skill).toContain('That is the answer: do not call it again, do not try another way round');
    // Without the grant, a code is kept from an agent in the record, in a subject and in the message itself, and is not quoted or forwarded.
    expect(agentsProse).toContain('in place of its subject and text a line saying what kind of message it is');
    expect(agentsProse).toContain('quoting or forwarding it is refused with `NOT_GRANTED`');
    expect(mcp).toContain('quoting or forwarding one is refused with `NOT_GRANTED`');
    expect(skill).toContain('refuse to quote or forward it (`NOT_GRANTED`)');
  });
});

describe('docs/mcp.md', () => {
  it('says includeAttachments=true sends what the page sends by default, not the pictures of the body', () => {
    const mcp = prose(read('docs/mcp.md'));
    const skill = prose(read('.agents/skills/mailsift/SKILL.md'));
    expect(mcp).not.toContain('pictures shown within the original\'s body included');
    expect(mcp).toContain('`true` (the default) for what the page sends by default, every file but the pictures of the original\'s body');
    expect(skill).not.toMatch(/pictures shown within its body \(`inline: true` in `prepare_forward`: logos, icons\) included/);
    expect(skill).toContain('every file of the original but the pictures of its body');
  });

  it('promises a named file only where the server can name one', () => {
    const skill = prose(read('.agents/skills/mailsift/SKILL.md'));
    expect(skill).toContain('`forward_original_gone`');
    expect(skill).toContain('`forward_original_unavailable`');
    expect(prose(read('docs/mcp.md'))).toContain('no file is named');
  });
});

describe('docs/web-view.md', () => {
  it('says that a sender whose images always load is said so, with the way back, and where the list lives', () => {
    const web = prose(read('docs/web-view.md'));
    expect(web).toContain('the line above the message says so and offers "Not always", which takes the sender off the list again');
    expect(web).toContain('The list is kept by this browser alone');
    // Signing out leaves it in the browser's storage, and the page says so rather than promising it is cleared.
    expect(web).not.toContain('signing out clears it');
    expect(web).toContain('Drafts and the senders whose images always load are kept in the browser\'s storage until they are sent, discarded or changed, or you sign out');
  });
});

describe('the endpoint on both protocol revisions', () => {
  it('docs/mcp.md names the revision a client is served on without asking, and says a GET is answered, not held open', () => {
    const text = prose(read('docs/mcp.md'));
    // The older one is the revision the SDK serves a client that does not ask what the server has.
    expect(text).toContain(`\`${LATEST_PROTOCOL_VERSION}\` and \`2026-07-28\``);
    expect(text).toMatch(/so a `GET` or a `DELETE` is answered `405`/);
  });

  it('says a line a client keeps open is cut when mailsift stops, and needs no block of its own in nginx', () => {
    const mcp = prose(read('docs/mcp.md'));
    expect(mcp).toContain('a keep-alive every fifteen seconds and nothing else');
    expect(mcp).toContain('it is cut when mailsift stops, as every connection is');
    const web = prose(read('docs/web-view.md'));
    expect(web).toContain('The MCP endpoint keeps a line open the same way');
    expect(web).toContain('`/mcp` needs no block of its own');
  });

  it('gives the page\'s live line and its letters the addresses they have under /v1, in the proxy examples', () => {
    for (const path of ['docs/web-view.md', 'docs/deployment.md']) {
      const text = read(path);
      expect(text, path).toContain('location /v1/events');
      expect(text, path).toContain('location /v1/send_mail');
      expect(text, path).not.toContain('/api/events');
      expect(text, path).not.toContain('/api/send');
    }
  });
});

describe('putting off until later', () => {
  it('says "Back now" brings a message back, and that only a cancelled reminder leaves it to its judgement', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    const skill = prose(read('.agents/skills/mailsift/SKILL.md'));
    expect(web).not.toContain('"Back now" cancels the reminder');
    expect(web).toContain('"Back now" brings the message back as if its time had come');
    expect(mcp).not.toContain('the message is in `needs_you` again if it was judged to matter (critical or notified), and otherwise only in `list_mail`');
    expect(mcp).toContain('arrived within the last 30 days');
    expect(mcp).toContain('`until: "now"`');
    expect(skill).not.toContain('The message is back in `needs_you` at once if it was judged to matter');
    expect(skill).toContain('`until: "now"`');
  });

  it('does not say codes and sign-in links are never in the queue, when one put off comes back', () => {
    const skill = prose(read('.agents/skills/mailsift/SKILL.md'));
    expect(skill).not.toContain('Verification codes, sign-in links and mailsift\'s own alerts and digests are never in it');
    expect(skill).toContain('unless the owner put one off and its time has come');
    expect(prose(read('docs/web-view.md'))).toContain('one you put off comes back like anything else');
  });
});

describe('the owner\'s sent mail', () => {
  it('has its two settings where settings are defined', () => {
    const settings = prose(read('src/settings-catalog.ts'));
    expect(settings).toContain("key: 'SENT_MAIL_ENABLED'");
    expect(settings).toContain("key: 'SENT_LOOKBACK_DAYS'");
  });

  it('is documented where it is set, said to be local, for the conversation only, and never sent to the model', () => {
    const config = prose(read('docs/configuration.md'));
    expect(config).toContain('It is used for the conversation only. It is never judged, never sent to the model');
    expect(config).toContain('What was stored before stays, and still shows in its conversations, until retention removes it');
    expect(prose(read('docs/web-view.md'))).toContain('used for the conversation only: it is never judged, never sent to the model');
    expect(prose(read('docs/mcp.md'))).toContain('used for the conversation only, and never judged or sent to the model');
    expect(prose(read('.agents/skills/mailsift/SKILL.md'))).toContain('it is never judged or sent to the model');
    // sentCount counts the window, wherever it is described.
    expect(prose(read('docs/mcp.md'))).toContain('how many of your messages it holds in that window (`sentCount`)');
    expect(prose(read('.agents/skills/mailsift/SKILL.md'))).toContain('holds within the window it lists (`sentCount`)');
    // Withheld is told apart from quiet digest mail, and an agent settling a message inside its hold is one way to it.
    expect(prose(read('docs/mcp.md'))).toContain('it is not quiet digest mail');
    expect(prose(read('docs/mcp.md'))).toContain('or an agent settled it inside its hold');
    expect(prose(read('.agents/skills/mailsift/SKILL.md'))).toContain('`withheld: true` means it was judged worth a notification');
    expect(prose(read('docs/web-view.md'))).toContain('one that would have been notified is not listed in the digest either');
    // The audit still records only that a letter left; the letter is kept for its conversation.
    expect(prose(read('docs/web-view.md'))).not.toContain('What is recorded about a sent message is that one left');
  });
});

describe('the whole mailbox', () => {
  it('does not say live mail never goes to the model, and says drafting sends it when pressed', () => {
    const web = prose(read('docs/web-view.md'));
    expect(web).not.toContain('nothing of it is stored, judged, sent to the model or put in the queue');
    expect(web).toContain('nothing of it goes to the model unless you ask, with **Draft it for me**');
    expect(web).toContain('Pressing it is asking for the text of the message being answered to go to the model');
    expect(web).toContain('its text reaches the model then, because you asked, and at no other time');
  });

  it('says which listed message is a stored record, and that a copy or a look-alike is not', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    const skill = prose(read('.agents/skills/mailsift/SKILL.md'));
    expect(web).toContain('It is that record only where the record says it is');
    expect(mcp).toContain('A listed message is the stored record only where the record says it is');
    expect(mcp).toContain('signed by this server with a key kept in the state database');
    expect(skill).toContain('Pass the handle, never the item\'s `messageId`');
    // get_mail takes a handle, as the server's instructions say every messageId tool does.
    expect(mcp).toContain('A handle can be given wherever a tool takes a `messageId`: `get_mail`');
  });

  it('says a listing ties a record only to its first message from its sender, and MCP reads a record as its key finds it', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    expect(web).toContain('its first message in that folder from its sender');
    expect(web).toContain('A later copy from the same sender is not it');
    expect(mcp).toContain('only its first message in that folder from its sender');
    expect(mcp).toContain('so a look-alike that borrowed its Message-ID is answered as not found');
  });

  it('says a listing asks once per page, not where search cannot say, and an action settles it there', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    expect(web).toContain('in one search for the whole page');
    expect(web).toContain('whether the record\'s own lookup finds this very message, and if so keeps the record\'s books');
    expect(mcp).toContain('QQ\'s search cannot, so it is not asked there');
  });

  it('says a stored message is found elsewhere only from its own sender, and a look-alike is not taken for it', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    expect(web).toContain('found anywhere else, a message with its Message-ID is it only when it is from the same sender');
    expect(mcp).toContain('a look-alike with its Message-ID is answered `NOT_FOUND`');
  });

  it('says how many search connections a mailbox has, and what a slow search is answered', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    expect(web).toContain('A mailbox has at most two such connections');
    expect(web).toContain('the page says that the mailbox did not answer the search in time');
    expect(mcp).toContain('A mailbox has at most two such connections');
    expect(mcp).toContain('the hint to narrow the search to one folder');
  });
});

describe('many at once', () => {
  it('says what a batch answers while the mailbox is still at it, how it is recorded, and what the owner filing a message does to the poll', () => {
    const web = prose(read('docs/web-view.md'));
    const mcp = prose(read('docs/mcp.md'));
    expect(mcp).toContain('or `pending` when the mailbox had not answered for it');
    expect(mcp).toContain('`alreadyDone` for a `snooze` of one marked done');
    expect(mcp).toContain('one audit row for every id asked about');
    expect(web).toContain('are still under way, not failed');
    expect(web).toContain('is written down as filed by you where it lands');
    expect(mcp).toContain('is written down as filed by the owner where it lands');
    // The page offers no Undo for a batch, and the documents do not promise one.
    expect(web).toContain('There is no Undo for a batch.');
    expect(web).not.toContain('Undo acts on the batch it undoes');
  });
});
