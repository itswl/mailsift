/**
 * Writing: a new message, an answer, a forward, or an agent's letter the
 * owner wants to change before it goes.
 *
 * It is one operation, send_mail, the same one an agent calls: the page adds
 * nothing of its own to what leaves. The letter is kept on this device while
 * it is being written, so closing the sheet by accident loses nothing, and a
 * send can be taken back for five seconds.
 */
import type { JSX } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { ApiError, call } from '../lib/api.ts';
import type { ComposeStart } from '../lib/compose.ts';
import { startCompose } from '../lib/compose.ts';
import { lang, t } from '../lib/i18n.ts';
import { dismissToast, overview, pulse, refreshOverview, sayFailed, toast } from '../lib/state.ts';
import { bytes, readStore, tick, writeStore } from '../lib/util.ts';
import { Icon } from '../ui/icons.tsx';
import { Confirm, Sheet, Switch } from '../ui/kit.tsx';

interface Kept { to: string; cc: string; bcc: string; subject: string; text: string; from: string }
interface File64 { name: string; type: string; size: number; data: string }
interface Original { partId: string; filename: string; inline?: boolean; sizeBytes?: number }
interface Contact { address: string; name: string }

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** The addresses a field names: "Ann <ann@x.com>, bob@y.org" is two. */
export function addresses(field: string): { list: string[]; bad?: string } {
  const list: string[] = [];
  for (const raw of field.split(/[,;，；\n]+/)) {
    const token = raw.trim();
    if (!token) continue;
    const bracketed = /<([^>]+)>/.exec(token);
    const address = (bracketed ? bracketed[1]! : token).trim();
    if (!ADDRESS.test(address)) return { list, bad: token };
    if (!list.some((known) => known.toLowerCase() === address.toLowerCase())) list.push(address);
  }
  return { list };
}

const letterId = (): string => {
  const raw = new Uint8Array(18);
  crypto.getRandomValues(raw);
  return Array.from(raw, (byte) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[byte % 64]).join('');
};

function readFile(file: File): Promise<File64> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const result = String(reader.result);
      resolve({ name: file.name || 'file', type: file.type || 'application/octet-stream', size: file.size, data: result.slice(result.indexOf(',') + 1) });
    };
    reader.readAsDataURL(file);
  });
}

/** One line of recipients, with the people already written to offered as they are typed. */
function People(props: { label: string; value: string; onChange: (value: string) => void; autofocus?: boolean }): JSX.Element {
  const [found, setFound] = useState<Contact[]>([]);
  const [at, setAt] = useState(0);
  const uid = useId();
  const listboxId = `${uid}-listbox`;
  const optionId = (index: number): string => `${uid}-option-${index}`;
  const timer = useRef(0);
  const last = props.value.split(/[,;，；]/).pop()?.trim() ?? '';
  useEffect(() => {
    clearTimeout(timer.current);
    if (last.length < 2 || ADDRESS.test(last)) { setFound([]); return undefined; }
    timer.current = window.setTimeout(() => {
      void call<{ contacts: Contact[] }>('find_contacts', { query: last, limit: 6 }).then((answer) => { setFound(answer.contacts); setAt(0); }, () => setFound([]));
    }, 180);
    return () => clearTimeout(timer.current);
  }, [last]);
  const take = (contact: Contact): void => {
    const before = props.value.slice(0, props.value.length - (props.value.split(/[,;，；]/).pop()?.length ?? 0));
    props.onChange(`${before}${before && !/\s$/.test(before) ? ' ' : ''}${contact.address}, `);
    setFound([]);
  };
  return (
    <div class="compose-row" style="position:relative">
      <span>{props.label}</span>
      <input
        type="text" inputMode="email" autocapitalize="off" autocorrect="off" spellcheck={false} value={props.value} data-autofocus={props.autofocus ? '' : undefined}
        aria-label={props.label} role="combobox" aria-expanded={found.length > 0} aria-controls={found.length > 0 ? listboxId : undefined}
        aria-activedescendant={found[at] ? optionId(at) : undefined} aria-autocomplete="list"
        onInput={(event) => props.onChange((event.target as HTMLInputElement).value)}
        onBlur={() => window.setTimeout(() => setFound([]), 150)}
        onKeyDown={(event) => {
          if (!found.length) return;
          if (event.key === 'ArrowDown') { event.preventDefault(); setAt((at + 1) % found.length); }
          else if (event.key === 'ArrowUp') { event.preventDefault(); setAt((at - 1 + found.length) % found.length); }
          else if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); take(found[at]!); }
          else if (event.key === 'Escape') { event.stopPropagation(); setFound([]); }
        }}
      />
      {found.length > 0 && (
        <div class="suggest" role="listbox" id={listboxId}>
          {found.map((contact, index) => (
            <button type="button" id={optionId(index)} tabIndex={-1} key={contact.address} role="option" aria-selected={index === at} onMouseDown={(event) => { event.preventDefault(); take(contact); }}>
              <span class="t-strong">{contact.name || contact.address}</span>{contact.name && <span class="ink-3"> · {contact.address}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Compose(props: { start: ComposeStart; onClose: () => void }): JSX.Element {
  const { start } = props;
  const accounts = (overview.value?.accounts ?? []).filter((account) => account.canSend);
  const limits = overview.value?.limits ?? { attachmentBytes: 20 * 1024 * 1024, attachmentFiles: 20, signatureChars: 2000 };
  const asked = start.proposal?.args ?? {};
  const draftKey = `ms-draft:${start.mode}:${start.messageId ?? start.proposal?.id ?? 'new'}`;
  const kept = readStore<Kept | null>(draftKey, null);
  const list = (value: unknown): string => (Array.isArray(value) ? value.join(', ') : '');

  const [to, setTo] = useState(kept?.to ?? list(asked['to']));
  const [cc, setCc] = useState(kept?.cc ?? list(asked['cc']));
  const [bcc, setBcc] = useState(kept?.bcc ?? list(asked['bcc']));
  const [copies, setCopies] = useState(Boolean((kept?.cc ?? list(asked['cc'])) || (kept?.bcc ?? list(asked['bcc']))));
  const [subject, setSubject] = useState(kept?.subject ?? String(asked['subject'] ?? ''));
  const [text, setText] = useState(kept?.text ?? String(asked['text'] ?? ''));
  const [from, setFrom] = useState(kept?.from || start.account || String(asked['account'] ?? asked['from'] ?? '') || accounts[0]?.address || '');
  const [quoted, setQuoted] = useState('');
  const [withQuote, setWithQuote] = useState(asked['quote'] !== false);
  const [signature, setSignature] = useState('');
  const [withSignature, setWithSignature] = useState(asked['signature'] !== false);
  const [originals, setOriginals] = useState<Original[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [files, setFiles] = useState<File64[]>(start.carry?.files ?? []);
  // The files the agent attached to the letter it asked to send: shown by name, kept unless taken off, never held here.
  const [askedFiles, setAskedFiles] = useState<Array<{ index: number; name: string; size?: number }>>(
    Array.isArray(asked['attachments']) ? asked['attachments'] as Array<{ index: number; name: string; size?: number }> : [],
  );
  const askedAttachments = Array.isArray(asked['attachments']);
  const [problem, setProblem] = useState('');
  const [loadingBase, setLoadingBase] = useState(start.mode !== 'new');
  const [drafting, setDrafting] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [askLine, setAskLine] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [signing, setSigning] = useState(false);
  const [signatureDraft, setSignatureDraft] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fixedFrom = start.mode === 'reply' || start.mode === 'replyAll';

  // What an answer or a forward starts from: who it goes to, its subject, what it carries below the text.
  useEffect(() => {
    if (start.mode === 'new' || !start.messageId) {
      setSignature(overview.value?.accounts.find((account) => account.address === from)?.signature ?? '');
      setLoadingBase(false);
      return;
    }
    let live = true;
    const language = lang.value;
    const read = start.mode === 'forward'
      ? call<Record<string, unknown>>('prepare_forward', { messageId: start.messageId, language })
      : call<Record<string, unknown>>('prepare_reply', { messageId: start.messageId, mode: start.mode, language });
    read.then((base) => {
      if (!live) return;
      if (!kept && !start.proposal) {
        if (start.mode !== 'forward') { setTo(list(base['to'])); setCc(list(base['cc'])); if (list(base['cc'])) setCopies(true); }
        setSubject(String(base['subject'] ?? ''));
      } else if (!subject) setSubject(String(base['subject'] ?? ''));
      setQuoted(String(base[start.mode === 'forward' ? 'forwarded' : 'quoted'] ?? ''));
      setSignature(String(base['signature'] ?? ''));
      if (base['account']) setFrom((before) => (fixedFrom || !before ? String(base['account']) : before));
      if (start.mode === 'forward') {
        const offered = (Array.isArray(base['attachments']) ? base['attachments'] : []) as Original[];
        setOriginals(offered);
        const named = asked['includeAttachments'];
        setChosen(Array.isArray(named) ? named as string[] : named === false ? [] : offered.filter((item) => !item.inline).map((item) => item.partId));
      }
      if (base['canSend'] === false) setProblem(t('write.noSend'));
    }, (error: unknown) => { if (live) sayFailed(error); }).finally(() => { if (live) setLoadingBase(false); });
    return () => { live = false; };
  }, []);
  // A new letter carries the signature of the mailbox it leaves from.
  useEffect(() => {
    if (start.mode === 'new' || start.mode === 'forward') setSignature(overview.value?.accounts.find((account) => account.address === from)?.signature ?? signature);
  }, [from]);
  // Kept on this device while it is written.
  useEffect(() => {
    if (to || cc || bcc || subject || text) writeStore(draftKey, { to, cc, bcc, subject, text, from });
  }, [to, cc, bcc, subject, text, from]);
  useEffect(() => {
    const node = area.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.max(180, node.scrollHeight)}px`;
  }, [text]);

  const dirty = Boolean(text.trim() || files.length || (start.mode === 'new' && (to || subject)));
  const total = files.reduce((sum, file) => sum + file.size, 0) + askedFiles.reduce((sum, file) => sum + (file.size ?? 0), 0)
    + originals.filter((item) => chosen.includes(item.partId)).reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);

  const addFiles = async (picked: FileList | File[] | null): Promise<void> => {
    if (!picked) return;
    const incoming = Array.from(picked);
    if (files.length + askedFiles.length + chosen.length + incoming.length > limits.attachmentFiles) { setProblem(t('write.tooMany', { n: limits.attachmentFiles })); return; }
    if (total + incoming.reduce((sum, file) => sum + file.size, 0) > limits.attachmentBytes) { setProblem(t('write.tooLarge', { limit: bytes(limits.attachmentBytes) })); return; }
    setProblem('');
    try { setFiles([...files, ...await Promise.all(incoming.map(readFile))]); } catch (error) { sayFailed(error); }
  };

  // Closed, a letter with something in it stays on this device, and is there again when writing is taken up.
  const close = (): void => {
    if (dirty) toast(t('write.kept'));
    else writeStore(draftKey, null);
    props.onClose();
  };

  const send = (): void => {
    const toList = addresses(to);
    const ccList = addresses(cc);
    const bccList = addresses(bcc);
    const bad = toList.bad ?? ccList.bad ?? bccList.bad;
    if (bad) { setProblem(t('write.badAddress', { address: bad })); return; }
    if (toList.list.length + ccList.list.length + bccList.list.length === 0) { setProblem(t('write.needTo')); return; }
    if (start.mode !== 'forward' && !text.trim()) { setProblem(t('write.needText')); return; }
    if (!from && start.mode === 'new') { setProblem(t('write.noMailbox')); return; }
    setProblem('');
    // A letter put back and sent again keeps its id: if the first went after all, it is not sent twice.
    const id = start.carry?.id ?? letterId();
    const letter: Record<string, unknown> = {
      id, text, to: toList.list, cc: ccList.list, bcc: bccList.list, subject, signature: withSignature, language: lang.value,
      ...(files.length || (start.proposal && askedAttachments) ? {
        attachments: [
          // The agent's own files, by their place in what it asked: the server has them, the page never did.
          ...(start.proposal ? askedFiles.map((file) => ({ fromProposal: file.index })) : []),
          ...files.map((file) => ({ name: file.name, type: file.type, data: file.data })),
        ],
      } : {}),
      ...(start.mode === 'forward'
        ? { forward: start.messageId, includeAttachments: chosen, ...(from ? { from } : {}) }
        : start.mode === 'new' ? { account: from } : { replyTo: start.messageId, replyAll: start.mode === 'replyAll', quote: withQuote && Boolean(quoted) }),
    };
    const again: ComposeStart = { ...start, carry: { id, files } };
    props.onClose();
    // Five seconds to take it back; then it leaves.
    let left = 5;
    let cancelled = false;
    let toastId = 0;
    const show = (): void => {
      dismissToast(toastId);
      toastId = toast(t('write.sending', { n: left }), {
        ms: 1300,
        action: { label: t('do.undo'), run: () => { cancelled = true; clearInterval(timer); startCompose(again); } },
      });
    };
    const leave = async (): Promise<void> => {
      try {
        // An agent's letter that the owner changed goes in the owner's name, and settles what the agent asked.
        if (start.proposal) {
          const { id: _id, ...changes } = letter;
          const answer = await call<{ error?: { message: string } }>('decide_proposal', { id: start.proposal.id, decision: 'approve', changes }, undefined, { timeoutMs: 120_000 });
          if (answer.error) throw new ApiError('ACTION_REFUSED', answer.error.message, 409);
        } else {
          await call('send_mail', letter, undefined, { timeoutMs: 120_000 });
        }
        tick();
        writeStore(draftKey, null);
        toast(t('write.sentTo', { who: [...toList.list, ...ccList.list].slice(0, 2).join(', ') + (toList.list.length + ccList.list.length > 2 ? '…' : '') }));
        pulse.value += 1;
        void refreshOverview().catch(() => undefined);
      } catch (error) {
        const failure = error as ApiError;
        if (failure.message?.includes('send_timeout')) {
          toast(t('write.unconfirmed'), { bad: true, ms: 12000, action: { label: t('write.openAgain'), run: () => startCompose(again) } });
        }
        else {
          sayFailed(error);
          // Nothing left: the letter is put back in front of its writer.
          startCompose(again);
        }
      }
    };
    show();
    const timer = window.setInterval(() => {
      if (cancelled) return;
      left -= 1;
      if (left <= 0) { clearInterval(timer); dismissToast(toastId); void leave(); } else show();
    }, 1000);
  };

  const draft = async (): Promise<void> => {
    setDrafting(true);
    setAskLine(false);
    try {
      const answer = await call<{ draft: string }>('draft_reply', {
        ...(start.messageId && start.mode !== 'forward' ? { messageId: start.messageId } : {}), instruction, ...(subject ? { subject } : {}),
      }, undefined, { timeoutMs: 120_000 });
      setText(answer.draft);
    } catch (error) { sayFailed(error); } finally { setDrafting(false); }
  };

  const title = start.mode === 'new' ? t('write.new') : start.mode === 'forward' ? t('write.forward') : t('write.reply');
  const canDraft = overview.value?.can.assistant && start.mode !== 'forward';

  return (
    <>
      <Sheet
        open full onClose={close} label={title}
        head={<>
          <h2 class="t-h2 grow clip">{title}</h2>
          <button class="btn primary small" onClick={send} disabled={loadingBase}><Icon name="send" size={16} />{t('do.send')}</button>
        </>}
      >
        <div
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => { event.preventDefault(); void addFiles(event.dataTransfer?.files ?? null); }}
          onPaste={(event) => {
            // A picture pasted into the letter becomes a file it carries.
            const pasted = Array.from(event.clipboardData?.files ?? []);
            if (pasted.length) { event.preventDefault(); void addFiles(pasted); }
          }}
        >
          {start.proposal && <p class="t-meta" style="padding:2px 0 8px">{t('ask.changes')}</p>}
          {(accounts.length > 1 || !fixedFrom) && accounts.length > 0 && (
            <div class="compose-row">
              <span>{t('write.from')}</span>
              {fixedFrom || accounts.length === 1
                ? <span class="grow clip">{from}</span>
                : (
                  <select value={from} aria-label={t('write.from')} onChange={(event) => setFrom((event.target as HTMLSelectElement).value)}>
                    {accounts.map((account) => <option value={account.address} key={account.address}>{account.name ? `${account.name} · ${account.address}` : account.address}</option>)}
                  </select>
                )}
            </div>
          )}
          <div style="position:relative">
            <People label={t('write.to')} value={to} onChange={setTo} autofocus={start.mode === 'new' || start.mode === 'forward'} />
            {!copies && <button class="linkbtn t-micro" style="position:absolute;right:0;top:10px" onClick={() => setCopies(true)}>{t('write.copies')}</button>}
          </div>
          {copies && <People label={t('write.cc')} value={cc} onChange={setCc} />}
          {copies && <People label={t('write.bcc')} value={bcc} onChange={setBcc} />}
          <div class="compose-row">
            <span>{t('write.subject')}</span>
            <input type="text" value={subject} aria-label={t('write.subject')} onInput={(event) => setSubject((event.target as HTMLInputElement).value)} />
          </div>

          <textarea
            ref={area} class="compose-text" value={text} placeholder={t('write.text')} aria-label={t('write.text')}
            data-autofocus={start.mode === 'reply' || start.mode === 'replyAll' ? '' : undefined}
            onInput={(event) => setText((event.target as HTMLTextAreaElement).value)}
          />

          {(files.length > 0 || originals.length > 0 || askedFiles.length > 0) && (
            <div style="margin-bottom:8px">
              {originals.length > 0 && <div class="t-micro" style="margin-bottom:6px">{t('write.original')}</div>}
              {originals.map((item) => (
                <label class="filechip" key={item.partId} style={chosen.includes(item.partId) ? undefined : 'opacity:.55'}>
                  <input type="checkbox" checked={chosen.includes(item.partId)} onChange={() => setChosen(chosen.includes(item.partId) ? chosen.filter((part) => part !== item.partId) : [...chosen, item.partId])} />
                  <span class="clip">{item.filename}</span><span class="ink-3">{bytes(item.sizeBytes)}</span>
                </label>
              ))}
              {askedFiles.map((file) => (
                <span class="filechip" key={`asked-${file.index}`} title={t('write.askedFile', { agent: start.proposal?.agent ?? '' })}>
                  <Icon name="clip" size={14} /><span class="clip">{file.name}</span>{file.size !== undefined && <span class="ink-3">{bytes(file.size)}</span>}
                  <button class="iconbtn" style="width:24px;height:24px" aria-label={t('do.remove')} onClick={() => setAskedFiles(askedFiles.filter((other) => other.index !== file.index))}><Icon name="close" size={14} /></button>
                </span>
              ))}
              {files.map((file, index) => (
                <span class="filechip" key={`${file.name}-${index}`}>
                  <Icon name="clip" size={14} /><span class="clip">{file.name}</span><span class="ink-3">{bytes(file.size)}</span>
                  <button class="iconbtn" style="width:24px;height:24px" aria-label={t('do.remove')} onClick={() => setFiles(files.filter((_, at) => at !== index))}><Icon name="close" size={14} /></button>
                </span>
              ))}
            </div>
          )}

          {problem && <p class="field-error" role="alert" style="margin:0 0 10px">{problem}</p>}

          <div class="row" style="flex-wrap:wrap;margin-bottom:14px">
            <button class="btn small" onClick={() => picker.current?.click()}><Icon name="clip" size={16} />{t('write.attach')}</button>
            <input ref={picker} type="file" multiple hidden onChange={(event) => { void addFiles((event.target as HTMLInputElement).files); (event.target as HTMLInputElement).value = ''; }} />
            {canDraft && (
              <button class="btn small" disabled={drafting} onClick={() => { if (start.mode === 'new' || text.trim()) setAskLine(true); else void draft(); }}>
                {drafting ? <span class="spin" /> : <Icon name="sparkle" size={16} />}{t(drafting ? 'write.drafting' : 'write.draft')}
              </button>
            )}
            <span class="grow" />
            <button class="btn small quiet danger" onClick={() => { if (dirty) setDiscarding(true); else { writeStore(draftKey, null); props.onClose(); } }}>{t('write.discard')}</button>
          </div>

          {(signature || start.mode !== 'forward') && (
            <div class="between" style="padding:8px 0;border-top:1px solid var(--line)">
              <button class="t-meta" style="text-align:left" onClick={() => { setSignatureDraft(signature); setSigning(true); }}>
                <span class="t-strong ink-2">{t('write.signature')}</span>
                <span class="clip2" style={`white-space:pre-wrap;opacity:${withSignature ? 1 : 0.5}`}>{signature || '—'}</span>
              </button>
              {signature && <Switch on={withSignature} label={t('write.signature')} onChange={setWithSignature} />}
            </div>
          )}
          {quoted && (
            <div style="padding:8px 0;border-top:1px solid var(--line)">
              <div class="between">
                <span class="t-meta">{t(start.mode === 'forward' ? 'write.forwarded' : 'write.quoted')}</span>
                {start.mode !== 'forward' && <Switch on={withQuote} label={t('write.quoted')} onChange={setWithQuote} />}
              </div>
              {(withQuote || start.mode === 'forward') && <div class="compose-quote clip3" style="-webkit-line-clamp:10;margin-top:8px">{quoted}</div>}
            </div>
          )}
        </div>
      </Sheet>

      <Sheet
        open={askLine} onClose={() => setAskLine(false)} title={t('write.draft')}
        foot={<><button class="btn quiet grow" onClick={() => setAskLine(false)}>{t('do.cancel')}</button><button class="btn primary grow" onClick={() => { void draft(); }}>{t('write.draft')}</button></>}
      >
        <label class="field">
          <span class="field-label">{t('write.draftLine')}</span>
          <textarea class="textarea" rows={3} maxLength={1000} value={instruction} onInput={(event) => setInstruction((event.target as HTMLTextAreaElement).value)} />
          {text.trim() && <span class="field-help">{t('write.draftReplace')}</span>}
        </label>
      </Sheet>
      <Sheet
        open={signing} onClose={() => setSigning(false)} title={t('write.signatureEdit', { account: from })}
        foot={<>
          <button class="btn quiet grow" onClick={() => setSigning(false)}>{t('do.cancel')}</button>
          <button
            class="btn primary grow"
            onClick={async () => {
              try {
                const answer = await call<{ signature: string }>('set_signature', { account: from, text: signatureDraft });
                setSignature(answer.signature);
                setSigning(false);
                toast(t('write.signatureSaved'));
                void refreshOverview().catch(() => undefined);
              } catch (error) { sayFailed(error); }
            }}
          >{t('do.save')}</button>
        </>}
      >
        <textarea class="textarea" rows={6} maxLength={limits.signatureChars} value={signatureDraft} onInput={(event) => setSignatureDraft((event.target as HTMLTextAreaElement).value)} />
      </Sheet>
      <Confirm
        open={discarding} title={t('write.discardAsk')} yes={t('write.discard')} danger
        onClose={() => setDiscarding(false)} onYes={() => { writeStore(draftKey, null); props.onClose(); }}
      />
    </>
  );
}
