import { useEffect, useRef, useState, type FormEvent, type JSX } from 'react';
import { LIMITS } from '@orbit/protocol';
import { describeError } from '../app/errors';
import { useSession } from '../app/hooks';
import { Button } from '../ui/Button';
import { TextField } from '../ui/TextField';
import { StateScreen } from './StateScreen';

/** How often the approval is looked for while the screen is visible. */
const POLL_MS = 2500;
/** A new code is asked for at nine tenths of the request's life, so the one on screen never runs out. */
const REFRESH_MS = Math.floor(LIMITS.linkTtlMs * 0.9);

/** `entering_failed`: the identity arrived (linked or restored) but the session could not read the account yet. */
type Stage = 'requesting' | 'ready' | 'request_failed' | 'stalled' | 'entering_failed';

/** The code group by group, each character on its own, so a screen reader spells it ("K 7 M 2, Q X 4 P, 9 W N D"). */
function spelled(code: string): string {
  return code
    .split('-')
    .map((group) => [...group].join(' '))
    .join(', ');
}

function codeOf(err: unknown): string | null {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'OrbitError' ? String((err as { code?: unknown }).code) : null;
}

/**
 * "Link this browser" (spec §4.4): this browser signed in without the account's identity (`awaiting_identity`). It shows
 * a link code to type on a device that is signed in (Devices, Link a device), waits for that device to approve, and
 * offers the recovery code instead. Either way the session reads the account again (`boot()`) and the chat list opens.
 *
 * The link code lives only in this component's state, and the recovery code only in its input (read when the form is
 * sent, cleared after). Leaving the screen cancels the link request.
 */
export function LinkThisBrowser(): JSX.Element {
  const session = useSession();
  const [code, setCode] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>('requesting');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  // The code on screen was replaced by a newer one (announced politely).
  const [renewed, setRenewed] = useState(false);
  const [busy, setBusy] = useState(false);

  const titleRef = useRef<HTMLHeadingElement>(null);
  const recoveryRef = useRef<HTMLInputElement>(null);
  // A restore or sign-out in flight: the poll waits (the client serialises calls, and a poll must not race a sign-out).
  const working = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  // One link request per attempt, renewed before it expires; leaving (or asking again) forgets it.
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requestedAt = 0;
    setStage('requesting');
    setCode(null);
    setError(null);
    setRenewed(false);
    const failed = (err: unknown): void => {
      if (!current) return;
      setError(describeError(err));
      setStage('request_failed');
    };
    const arm = (): void => {
      requestedAt = Date.now();
      clearTimeout(timer);
      timer = setTimeout(renew, REFRESH_MS);
    };
    const renew = (): void => {
      // A restore or sign-out in flight owns the client: look again soon.
      if (working.current) {
        timer = setTimeout(renew, POLL_MS);
        return;
      }
      session.client.link.request().then((r) => {
        if (!current) return;
        setCode(r.code);
        setRenewed(true);
        arm();
      }, failed);
    };
    // A page that was asleep may have outlived the request: renew as soon as it shows again.
    const onShown = (): void => {
      if (current && requestedAt > 0 && document.visibilityState === 'visible' && Date.now() - requestedAt >= REFRESH_MS) renew();
    };
    document.addEventListener('visibilitychange', onShown);
    session.client.link.request().then((r) => {
      if (!current) return;
      setCode(r.code);
      setStage('ready');
      arm();
    }, failed);
    return () => {
      current = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShown);
      session.client.link.cancel();
    };
  }, [session, attempt]);

  // The session reads the account again: linked (or restored) opens the app. Failing that, say so.
  const enter = async (): Promise<boolean> => {
    try {
      await session.boot();
      return true;
    } catch (err) {
      // The link or the recovery code is used up: the only way on is to read the account again.
      if (mounted.current) {
        setError(describeError(err));
        setStage('entering_failed');
      }
      return false;
    }
  };

  const retryEnter = async (): Promise<void> => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    await enter();
    working.current = false;
    if (mounted.current) setBusy(false);
  };

  // Poll while a code is shown. A network failure is waited out; any other failure ends the request: the status is read
  // (a poll that failed after storing leaves the account signed in), and if the browser still awaits, a new code is offered.
  useEffect(() => {
    if (stage !== 'ready') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A poll (and what follows it) is running: it schedules the next one itself, so a page showing again must not.
    let inFlight = false;
    // A hidden tab does not poll at all: the chain is paused and picks up when the page shows again.
    const onShown = (): void => {
      if (session.isVisible() && timer === undefined && !inFlight) schedule();
    };
    const schedule = (): void => {
      if (stopped) return;
      clearTimeout(timer);
      if (!session.isVisible()) {
        timer = undefined;
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        // Hidden meanwhile: pause; `onShown` picks the chain up again.
        if (session.isVisible()) void tick();
      }, POLL_MS);
    };
    document.addEventListener('visibilitychange', onShown);
    const tick = async (): Promise<void> => {
      inFlight = true;
      try {
        await run();
      } finally {
        inFlight = false;
      }
    };
    const run = async (): Promise<void> => {
      if (stopped) return;
      if (working.current) {
        schedule();
        return;
      }
      try {
        const result = await session.client.link.poll();
        if (stopped) return;
        if (result === 'linked') {
          await enter();
          return;
        }
      } catch (err) {
        if (stopped) return;
        if (codeOf(err) === 'network') {
          schedule();
          return;
        }
        if (!(await enter())) return;
        if (mounted.current && !stopped) {
          setError(describeError(err));
          setStage('stalled');
        }
        return;
      }
      schedule();
    };
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShown);
    };
    // `enter` only reads `session` and refs.
  }, [stage, session]);

  useEffect(() => {
    if (recovering) recoveryRef.current?.focus();
  }, [recovering]);

  const showRecovery = (on: boolean): void => {
    setError(stage === 'request_failed' || stage === 'stalled' ? error : null);
    setRecovering(on);
  };

  const restore = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    const field = recoveryRef.current;
    const recoveryCode = field?.value ?? '';
    if (working.current || recoveryCode.trim() === '') return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await session.client.account.restore({ recoveryCode });
    } catch (err) {
      working.current = false;
      if (mounted.current) {
        setBusy(false);
        setError(describeError(err));
        // The field stays as typed, to correct it; focus stays in it (it is read-only while busy, so it may have lost it).
        window.setTimeout(() => recoveryRef.current?.focus(), 0);
      }
      return;
    }
    if (field !== null) field.value = '';
    await enter();
    working.current = false;
    if (mounted.current) setBusy(false);
  };

  const signOut = async (): Promise<void> => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await session.client.account.logout();
      await session.boot();
    } catch (err) {
      if (mounted.current) setError(describeError(err));
    }
    working.current = false;
    if (mounted.current) setBusy(false);
  };

  return (
    <StateScreen title="Link this browser" titleRef={titleRef}>
      {stage === 'entering_failed' ? (
        <Button variant="primary" busy={busy} onClick={() => void retryEnter()}>
          Try again
        </Button>
      ) : recovering ? (
        <form className="link-browser__form" noValidate onSubmit={(e) => void restore(e)}>
          <p>Type the recovery code you saved when you created this account.</p>
          <TextField
            ref={recoveryRef}
            label="Recovery code"
            name="recovery-code"
            type="text"
            readOnly={busy}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
          />
          <Button type="submit" variant="primary" block busy={busy}>
            {busy ? 'Restoring…' : 'Restore'}
          </Button>
          <Button variant="ghost" block disabled={busy} onClick={() => showRecovery(false)}>
            Use a link code instead
          </Button>
        </form>
      ) : (
        <>
          <p>On a device where you're signed in, open Devices → Link a device and type this code.</p>
          {code === null ? (
            stage === 'requesting' ? (
              <p>Getting a code…</p>
            ) : null
          ) : (
            <div role="group" aria-label={`Link code: ${spelled(code)}`} className="link-browser__code">
              <span aria-hidden="true">{code}</span>
            </div>
          )}
          {stage === 'ready' ? (
            <p role="status" aria-live="polite">
              Waiting for approval…{renewed ? ' This code was replaced by a new one; use the one shown now.' : ''}
            </p>
          ) : null}
          {stage === 'ready' ? (
            <p className="state-screen__note">The code changes every few minutes. If no device approves within an hour, this browser is signed out and you have to sign in again.</p>
          ) : null}
          {stage === 'request_failed' ? (
            <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          ) : null}
          {stage === 'stalled' ? (
            <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
              Get a new code
            </Button>
          ) : null}
          <Button variant="ghost" disabled={busy} onClick={() => showRecovery(true)}>
            Use your recovery code instead
          </Button>
        </>
      )}
      {error === null ? null : (
        <p role="alert" className="link-browser__error">
          {error}
        </p>
      )}
      <p className="state-screen__note">Without another signed-in device or your recovery code, this account can't be opened here.</p>
      <div className="state-screen__actions">
        <Button variant="secondary" busy={busy} onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </StateScreen>
  );
}
