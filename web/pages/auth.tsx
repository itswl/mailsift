/**
 * The two screens before anyone is signed in: claiming a server nobody has
 * claimed yet, and signing in. The password is the owner's alone and is
 * typed only here; an agent never sees this page.
 */
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { ApiError, auth } from '../lib/api.ts';
import { lang, setLang, t } from '../lib/i18n.ts';
import { boot, start } from '../lib/state.ts';

const PASSWORD_MIN = 10;

function Frame(props: { title: string; intro: string; children: JSX.Element | JSX.Element[] }): JSX.Element {
  return (
    <div class="auth">
      <div class="auth-card">
        <div class="brand"><img src="/icon-192.png?v=4" alt="" width="34" height="34" />mailsift</div>
        <h1 class="t-h1">{props.title}</h1>
        <p class="ink-2" style="margin:8px 0 20px">{props.intro}</p>
        {props.children}
        <p class="t-micro" style="margin-top:22px;text-align:center">
          <button class="linkbtn" onClick={() => setLang(lang.value === 'en' ? 'zh-CN' : 'en')}>{lang.value === 'en' ? '中文' : 'English'}</button>
        </p>
      </div>
    </div>
  );
}

export function SignIn(): JSX.Element {
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Frame title={t('auth.signin')} intro={t('auth.intro')}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setProblem('');
          try {
            await auth('', { password });
            boot.value = 'loading';
            await start();
          } catch (error) {
            const failure = error as ApiError;
            setProblem(failure.status === 429 ? t('auth.tooMany') : failure.status === 401 ? t('auth.wrong') : t('error.generic', { message: failure.message }));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label class="field">
          <span class="field-label">{t('auth.password')}</span>
          <input class="input" type="password" autocomplete="current-password" required autofocus value={password} onInput={(event) => setPassword((event.target as HTMLInputElement).value)} />
          {problem && <span class="field-error" role="alert">{problem}</span>}
        </label>
        <button class="btn primary block" style="margin-top:16px" disabled={busy || !password}>{busy ? <span class="spin" /> : t('auth.signin')}</button>
      </form>
      <p class="t-micro" style="margin-top:16px">{t('auth.forgot')}</p>
      <p class="t-micro" style="margin-top:6px">{t('auth.agentsNote')}</p>
    </Frame>
  );
}

export function Claim(): JSX.Element {
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Frame title={t('auth.claimTitle')} intro={t('auth.claimIntro')}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setProblem('');
          try {
            await auth('/claim', { code: code.trim(), password });
            boot.value = 'loading';
            await start();
          } catch (error) {
            const failure = error as ApiError;
            setProblem(failure.status === 429 ? t('auth.tooMany') : failure.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label class="field">
          <span class="field-label">{t('auth.code')}</span>
          <input class="input mono" autocomplete="one-time-code" autocapitalize="characters" spellcheck={false} required autofocus value={code} onInput={(event) => setCode((event.target as HTMLInputElement).value)} />
          <span class="field-help">{t('auth.codeHelp')}</span>
        </label>
        <label class="field">
          <span class="field-label">{t('auth.newPassword')}</span>
          <input class="input" type="password" autocomplete="new-password" required minLength={PASSWORD_MIN} value={password} onInput={(event) => setPassword((event.target as HTMLInputElement).value)} />
          <span class="field-help">{t('auth.passwordHelp', { n: PASSWORD_MIN })}</span>
          {problem && <span class="field-error" role="alert">{problem}</span>}
        </label>
        <button class="btn primary block" style="margin-top:16px" disabled={busy || !code.trim() || password.length < PASSWORD_MIN}>{busy ? <span class="spin" /> : t('auth.claim')}</button>
      </form>
    </Frame>
  );
}
