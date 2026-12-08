export type CloseReason = 'replaced' | 'revoked';

export interface DeliveryListener {
  notify(): void;
  close(reason: CloseReason): void;
}

/**
 * Implementations must never throw from `notify`, `close` or `closeAccount`: callers invoke them
 * after the transaction has committed and rely on that (a throw there could not undo anything).
 */
export interface DeliveryNotifier {
  /**
   * Registers the single listener for a device; an existing listener is closed with
   * 'replaced'. Returns an unregister function (a no-op if this listener was already replaced).
   */
  register(accountId: string, deviceId: number, listener: DeliveryListener): () => void;
  notify(accountId: string, deviceId: number): void;
  close(accountId: string, deviceId: number, reason: 'revoked'): void;
  closeAccount(accountId: string, reason: 'revoked'): void;
}

/**
 * Single-process notifier. Listener failures are swallowed so one bad socket cannot break
 * a send; there is no logger here by design.
 */
export class InProcessNotifier implements DeliveryNotifier {
  private readonly listeners = new Map<string, DeliveryListener>();
  /** accountId -> device ids that currently have a listener. */
  private readonly devicesByAccount = new Map<string, Set<number>>();

  register(accountId: string, deviceId: number, listener: DeliveryListener): () => void {
    const key = keyOf(accountId, deviceId);
    const existing = this.listeners.get(key);
    if (existing === listener) return () => this.unregister(accountId, deviceId, listener);
    if (existing !== undefined) {
      this.listeners.delete(key);
      safely(() => existing.close('replaced'));
    }
    this.listeners.set(key, listener);
    this.addDevice(accountId, deviceId);
    return () => this.unregister(accountId, deviceId, listener);
  }

  notify(accountId: string, deviceId: number): void {
    const listener = this.listeners.get(keyOf(accountId, deviceId));
    if (listener !== undefined) safely(() => listener.notify());
  }

  close(accountId: string, deviceId: number, reason: 'revoked'): void {
    const key = keyOf(accountId, deviceId);
    const listener = this.listeners.get(key);
    if (listener === undefined) return;
    this.removeDevice(accountId, deviceId);
    this.listeners.delete(key);
    safely(() => listener.close(reason));
  }

  closeAccount(accountId: string, reason: 'revoked'): void {
    const devices = this.devicesByAccount.get(accountId);
    if (devices === undefined) return;
    this.devicesByAccount.delete(accountId);
    const doomed: DeliveryListener[] = [];
    for (const deviceId of devices) {
      const key = keyOf(accountId, deviceId);
      const listener = this.listeners.get(key);
      if (listener !== undefined) {
        this.listeners.delete(key);
        doomed.push(listener);
      }
    }
    for (const listener of doomed) safely(() => listener.close(reason));
  }

  private unregister(accountId: string, deviceId: number, listener: DeliveryListener): void {
    const key = keyOf(accountId, deviceId);
    if (this.listeners.get(key) !== listener) return;
    this.listeners.delete(key);
    this.removeDevice(accountId, deviceId);
  }

  private addDevice(accountId: string, deviceId: number): void {
    let devices = this.devicesByAccount.get(accountId);
    if (devices === undefined) {
      devices = new Set<number>();
      this.devicesByAccount.set(accountId, devices);
    }
    devices.add(deviceId);
  }

  private removeDevice(accountId: string, deviceId: number): void {
    const devices = this.devicesByAccount.get(accountId);
    if (devices === undefined) return;
    devices.delete(deviceId);
    if (devices.size === 0) this.devicesByAccount.delete(accountId);
  }
}

function keyOf(accountId: string, deviceId: number): string {
  return `${accountId}:${deviceId}`;
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // A failing listener must not affect delivery to others or the caller.
  }
}
