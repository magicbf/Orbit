import { describe, expect, it } from 'vitest';
import { InProcessNotifier, type CloseReason, type DeliveryListener } from '../src/delivery';

interface FakeListener extends DeliveryListener {
  notified: number;
  closed: CloseReason[];
}

function fake(): FakeListener {
  const l: FakeListener = {
    notified: 0,
    closed: [],
    notify() {
      l.notified += 1;
    },
    close(reason: CloseReason) {
      l.closed.push(reason);
    },
  };
  return l;
}

describe('InProcessNotifier', () => {
  it('notify reaches only the matching account and device', () => {
    const n = new InProcessNotifier();
    const a1 = fake();
    const a2 = fake();
    const b1 = fake();
    n.register('acc-a', 1, a1);
    n.register('acc-a', 2, a2);
    n.register('acc-b', 1, b1);

    n.notify('acc-a', 1);
    expect([a1.notified, a2.notified, b1.notified]).toEqual([1, 0, 0]);
  });

  it('notify for an unknown device is a no-op', () => {
    const n = new InProcessNotifier();
    const a1 = fake();
    n.register('acc-a', 1, a1);

    expect(() => n.notify('acc-a', 99)).not.toThrow();
    expect(() => n.notify('nobody', 1)).not.toThrow();
    expect(a1.notified).toBe(0);
    expect(a1.closed).toEqual([]);
  });

  it('registering a second listener closes the first with replaced and notifies only the second', () => {
    const n = new InProcessNotifier();
    const first = fake();
    const second = fake();
    n.register('acc-a', 1, first);
    n.register('acc-a', 1, second);

    expect(first.closed).toEqual(['replaced']);
    expect(second.closed).toEqual([]);

    n.notify('acc-a', 1);
    expect(first.notified).toBe(0);
    expect(second.notified).toBe(1);
  });

  it('unregistering a replaced listener does not remove its replacement', () => {
    const n = new InProcessNotifier();
    const first = fake();
    const second = fake();
    const unregisterFirst = n.register('acc-a', 1, first);
    n.register('acc-a', 1, second);

    unregisterFirst();
    n.notify('acc-a', 1);
    expect(second.notified).toBe(1);
    expect(second.closed).toEqual([]);
  });

  it('unregister removes the current listener so later notifies do nothing', () => {
    const n = new InProcessNotifier();
    const l = fake();
    const unregister = n.register('acc-a', 1, l);

    unregister();
    n.notify('acc-a', 1);
    expect(l.notified).toBe(0);
    expect(l.closed).toEqual([]);
  });

  it('close closes only the matching device with revoked and removes it', () => {
    const n = new InProcessNotifier();
    const target = fake();
    const sibling = fake();
    const other = fake();
    n.register('acc-a', 1, target);
    n.register('acc-a', 2, sibling);
    n.register('acc-b', 1, other);

    n.close('acc-a', 1, 'revoked');
    expect(target.closed).toEqual(['revoked']);
    expect(sibling.closed).toEqual([]);
    expect(other.closed).toEqual([]);

    n.notify('acc-a', 1);
    expect(target.notified).toBe(0);
    n.notify('acc-a', 2);
    expect(sibling.notified).toBe(1);
  });

  it('close for an unknown device is a no-op', () => {
    const n = new InProcessNotifier();
    expect(() => n.close('acc-a', 5, 'revoked')).not.toThrow();
  });

  it('closeAccount closes every device of that account with revoked and leaves other accounts alone', () => {
    const n = new InProcessNotifier();
    const a1 = fake();
    const a2 = fake();
    const a3 = fake();
    const b1 = fake();
    n.register('acc-a', 1, a1);
    n.register('acc-a', 2, a2);
    n.register('acc-a', 3, a3);
    n.register('acc-b', 1, b1);

    n.closeAccount('acc-a', 'revoked');
    expect(a1.closed).toEqual(['revoked']);
    expect(a2.closed).toEqual(['revoked']);
    expect(a3.closed).toEqual(['revoked']);
    expect(b1.closed).toEqual([]);

    n.notify('acc-a', 1);
    n.notify('acc-a', 2);
    n.notify('acc-a', 3);
    expect(a1.notified + a2.notified + a3.notified).toBe(0);
    n.notify('acc-b', 1);
    expect(b1.notified).toBe(1);
  });

  it('a device can be registered again after its account was closed', () => {
    const n = new InProcessNotifier();
    n.register('acc-a', 1, fake());
    n.closeAccount('acc-a', 'revoked');

    const again = fake();
    n.register('acc-a', 1, again);
    n.notify('acc-a', 1);
    expect(again.notified).toBe(1);
  });

  it('a listener whose notify throws does not stop the others and does not throw out', () => {
    const n = new InProcessNotifier();
    const bad: DeliveryListener = {
      notify() {
        throw new Error('socket exploded');
      },
      close() {},
    };
    const good = fake();
    n.register('acc-a', 1, bad);
    n.register('acc-a', 2, good);

    expect(() => n.notify('acc-a', 1)).not.toThrow();
    expect(() => n.notify('acc-a', 2)).not.toThrow();
    expect(good.notified).toBe(1);
  });

  it('a listener whose close throws does not stop closeAccount from closing the others', () => {
    const n = new InProcessNotifier();
    const bad: DeliveryListener = {
      notify() {},
      close() {
        throw new Error('socket exploded');
      },
    };
    const good = fake();
    n.register('acc-a', 1, bad);
    n.register('acc-a', 2, good);

    expect(() => n.closeAccount('acc-a', 'revoked')).not.toThrow();
    expect(good.closed).toEqual(['revoked']);
  });

  it('a listener whose replaced-close throws does not stop registration', () => {
    const n = new InProcessNotifier();
    const bad: DeliveryListener = {
      notify() {},
      close() {
        throw new Error('socket exploded');
      },
    };
    const next = fake();
    n.register('acc-a', 1, bad);

    expect(() => n.register('acc-a', 1, next)).not.toThrow();
    n.notify('acc-a', 1);
    expect(next.notified).toBe(1);
  });

  it('the same device id under two accounts does not interfere', () => {
    const n = new InProcessNotifier();
    const a = fake();
    const b = fake();
    n.register('acc-a', 1, a);
    n.register('acc-b', 1, b);

    n.close('acc-a', 1, 'revoked');
    expect(a.closed).toEqual(['revoked']);
    expect(b.closed).toEqual([]);

    n.notify('acc-b', 1);
    expect(b.notified).toBe(1);
  });
});
