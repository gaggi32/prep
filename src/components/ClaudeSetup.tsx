// The first-run card (docs/SPEC.md): what Prep needs before it can make a
// pack. Checking uses no tokens. The library shows it only when something is
// missing.

import { useCallback, useEffect, useState } from 'react';

import { appInfo, claudeStatus, openLink, type ClaudeStatus } from '@/lib/app/native';
import { asApiError } from '@/lib/store/errors';

const INSTALL = 'https://claude.com/claude-code';

/** Whether packs can be made. Not being able to ask about the sign-in doesn't count against it. */
export function claudeReady(s: ClaudeStatus): boolean {
  return s.usable && s.signedIn !== false;
}

/** "subscription (pro)", as the sign-in is called in the app. */
export function accountText(s: ClaudeStatus): string {
  if (s.signedIn === false) return 'not signed in';
  if (s.signedIn === null) return 'sign-in not known';
  if (s.authMethod === 'claude.ai') return s.plan ? `signed in · subscription (${s.plan})` : 'signed in · subscription';
  return s.authMethod === 'api_key' ? 'signed in · API key' : 'signed in';
}

/** The status, asked for when the screen opens and whenever `recheck` is called. */
export function useClaudeStatus(): {
  status: ClaudeStatus | null;
  checking: boolean;
  error: string | null;
  recheck: () => void;
} {
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const recheck = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    let current = true;
    setChecking(true);
    claudeStatus()
      .then((s) => {
        if (!current) return;
        setStatus(s);
        setError(null);
      })
      .catch((err) => current && setError(asApiError(err, 'Could not look for Claude Code.').message))
      .finally(() => current && setChecking(false));
    return () => {
      current = false;
    };
  }, [round]);

  return { status, checking, error, recheck };
}

function Step({ ok, title, children }: { ok: boolean; title: string; children: React.ReactNode }) {
  return (
    <li className="setup-step">
      <span className={`setup-dot${ok ? ' is-ok' : ''}`} role="img" aria-label={ok ? 'done' : 'to do'} />
      <div className="setup-step__text">
        <p className="setup-step__title">{title}</p>
        <div className="rt-small rt-ink-faint">{children}</div>
      </div>
    </li>
  );
}

type Props = { status: ClaudeStatus; checking: boolean; onTest: () => void; onMoveFolder: () => void };

export function ClaudeSetup({ status, checking, onTest, onMoveFolder }: Props) {
  const [packsDir, setPacksDir] = useState('');
  useEffect(() => {
    appInfo()
      .then((info) => setPacksDir(info.packsDir))
      .catch(() => {});
  }, []);

  return (
    <section className="pp-panel setup">
      <p className="setup__title">Prep makes packs with Claude Code</p>
      <p className="setup__text">It runs on this computer and uses your Claude subscription.</p>
      <ol className="setup-steps">
        <Step ok={status.usable} title={status.usable ? `Claude Code ${status.version} is installed` : 'Install Claude Code'}>
          {status.usable ? (
            <span className="rt-mono set-path">{status.path}</span>
          ) : (
            <>
              {status.problem}{' '}
              {!status.path && (
                <button type="button" className="rt-linkbtn" onClick={() => void openLink(INSTALL).catch(() => {})}>
                  how to install it
                </button>
              )}
            </>
          )}
        </Step>
        <Step ok={status.usable && status.signedIn !== false} title={status.signedIn ? 'Signed in' : 'Sign in'}>
          {status.usable && status.signedIn !== false
            ? accountText(status)
            : 'Open a terminal, run “claude” and type “/login”. Use the account with your subscription.'}
        </Step>
        <Step ok title="Packs folder">
          <span className="rt-mono set-path">{packsDir}</span>{' '}
          <button type="button" className="rt-linkbtn" onClick={onMoveFolder}>
            change
          </button>
        </Step>
      </ol>
      <div className="rt-btnrow">
        <button type="button" className="rt-btn rt-btn--sm rt-btn--primary" disabled={checking} onClick={onTest}>
          {checking ? 'testing…' : 'test'}
        </button>
      </div>
    </section>
  );
}
