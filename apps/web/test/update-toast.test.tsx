import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { UpdateToast } from '../src/app/UpdateToast';

function fakeContainer(waiting: { postMessage: (m: unknown) => void } | null) {
  const target = new EventTarget();
  const registration = { waiting, installing: null, addEventListener: () => undefined, removeEventListener: () => undefined };
  return {
    target,
    container: Object.assign(target, {
      controller: {},
      getRegistration: () => Promise.resolve(registration),
    }) as unknown as ServiceWorkerContainer,
  };
}

describe('UpdateToast', () => {
  it('appears when a waiting worker exists, reload posts skipWaiting once and reloads', async () => {
    const postMessage = vi.fn();
    const reload = vi.fn();
    const { container, target } = fakeContainer({ postMessage });
    render(<UpdateToast container={container} reload={reload} />);

    const button = await screen.findByRole('button', { name: 'Reload' });
    expect(screen.getByRole('status')).toHaveTextContent('Update available');
    expect(postMessage).not.toHaveBeenCalled();

    await userEvent.setup().click(button);
    await userEvent.setup().click(button);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'skipWaiting' });
    expect(reload).not.toHaveBeenCalled();

    act(() => {
      target.dispatchEvent(new Event('controllerchange'));
      target.dispatchEvent(new Event('controllerchange'));
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('shows nothing without a waiting worker', async () => {
    const { container } = fakeContainer(null);
    render(<UpdateToast container={container} reload={vi.fn()} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });
});
