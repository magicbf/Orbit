import { MemoryStore } from '@orbit/client-core';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SessionContext, useMessages, useSessionState } from '../src/app/hooks';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { FakeClient } from '../src/test-support/fake-client';
import { manualFrames } from '../src/test-support/frames';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function Probe() {
  const state = useSessionState();
  const bob = useMessages('bob');
  return (
    <div>
      <p data-testid="phase">{state.phase}</p>
      <p data-testid="unread">{state.unreadTotal}</p>
      <p data-testid="bodies">{bob.messages.map((m) => m.body).join(',')}</p>
      <p data-testid="more">{String(bob.hasMore)}</p>
    </div>
  );
}

describe('hooks', () => {
  it('useSessionState and useMessages follow the session', async () => {
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    client.seed('bob', [{ direction: 'in', body: 'first' }]);
    const frames = manualFrames();
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: frames.schedule });
    render(
      <SessionContext.Provider value={session}>
        <Probe />
      </SessionContext.Provider>,
    );
    expect(screen.getByTestId('phase')).toHaveTextContent('booting');
    await act(async () => {
      await session.boot();
      await settle();
    });
    expect(screen.getByTestId('phase')).toHaveTextContent('signed_in');
    expect(screen.getByTestId('unread')).toHaveTextContent('1');
    expect(screen.getByTestId('bodies')).toHaveTextContent('first');
    expect(screen.getByTestId('more')).toHaveTextContent('false');

    await act(async () => {
      client.receive('bob', 'second');
      frames.run();
      await settle();
    });
    expect(screen.getByTestId('bodies')).toHaveTextContent('first,second');
    expect(screen.getByTestId('unread')).toHaveTextContent('2');
    session.dispose();
  });

  it('useSessionState outside a provider throws a clear error', () => {
    function Lonely() {
      useSessionState();
      return null;
    }
    const original = console.error;
    console.error = () => {};
    try {
      expect(() => render(<Lonely />)).toThrow(/SessionContext/);
    } finally {
      console.error = original;
    }
  });
});
