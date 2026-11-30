// The first-run card (docs/SPEC.md): what Prep needs before it can make a
// pack. Checking uses no tokens. The library shows it only when something is
// missing.

import { useCallback, useEffect, useState } from 'react';

import { appInfo, claudeStatus, openLink, type ClaudeStatus } from '@/lib/app/native';
import { useSettings } from '@/lib/app/settings';
import { asApiError } from '@/lib/store/errors';

import { Choice } from './Fields';

const INSTALL = 'https://claude.com/claude-code';

/** API settings were found, and it isn't chosen yet whether to use them. */
export function mustChoose(s: ClaudeStatus, useEnv: boolean | null): boolean {
  return s.envNames.length > 0 && useEnv === null;
}

/** Whether packs can be made. Not being able to ask about the sign-in doesn't count against it. */
export function claudeReady(s: ClaudeStatus, useEnv: boolean | null): boolean {
  return s.usable && s.signedIn !== false && !mustChoose(s, useEnv);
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
  const useEnv = useSettings().settings?.useEnvSignIn;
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
  }, [round, useEnv]);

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

export const ENV_HINT = 'Using them can cost money for each use. Without them, Claude Code uses its other sign-in.';

/** Whether Claude Code gets the API settings found on this computer. Prep never chooses. */
export function EnvChoice({ onError }: { onError: (text: string) => void }) {
  const { settings, save } = useSettings();
  if (!settings) return null;
  const choose = (useEnvSignIn: boolean) =>
    void save({ ...settings, useEnvSignIn }).catch((err) => onError(asApiError(err).message));
  return (
    <Choice
      label="API settings on this computer"
      value={settings.useEnvSignIn === null ? '' : settings.useEnvSignIn ? 'use' : 'ignore'}
      onChange={(v) => choose(v === 'use')}
      options={[
        ['use', 'use them'],
        ['ignore', 'don’t use them'],
      ]}
    />
  );
}

type Props = { status: ClaudeStatus; checking: boolean; onTest: () => void; onMoveFolder: () => void };

export function ClaudeSetup({ status, checking, onTest, onMoveFolder }: Props) {
  const [packsDir, setPacksDir] = useState('');
  const [error, setError] = useState('');
  const { settings } = useSettings();
  useEffect(() => {
    appInfo()
      .then((info) => setPacksDir(info.packsDir))
      .catch(() => {});
  }, []);

  return (
    <section className="pp-panel setup">
      <p className="setup__title">Prep makes packs with Claude Code</p>
      <p className="setup__text">It runs on this computer, with your own sign-in. You need to be 18 or older to use Claude.</p>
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
            : 'Open a terminal, run “claude” and type “/login”. You can use any sign-in Claude Code offers.'}
        </Step>
        {status.envNames.length > 0 && (
          <Step ok={!mustChoose(status, settings?.useEnvSignIn ?? null)} title="API settings on this computer">
            <p>
              Found {status.envNames.join(', ')}. {ENV_HINT}
            </p>
            <EnvChoice onError={setError} />
            {error && <p>{error}</p>}
          </Step>
        )}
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
