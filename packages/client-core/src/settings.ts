import { randomBytes, toBase64Url } from '@orbit/crypto';
import { withBackupDirty } from './backup';
import type { Core } from './core';
import { keys, listJson, loadAccount, put, type AccountRecord, type OutboxRecord } from './state';
import { OrbitError } from './errors';

// The two privacy switches (spec: read receipts, typing). Both on unless the account says otherwise.

export interface PrivacySettings {
  readReceipts: boolean;
  typing: boolean;
}

const CONTENT_ID_BYTES = 16;

export function currentSettings(account: AccountRecord): PrivacySettings {
  return { readReceipts: account.settings?.readReceipts ?? true, typing: account.settings?.typing ?? true };
}

export async function getSettings(core: Core): Promise<PrivacySettings> {
  const account = await loadAccount(core.store);
  if (account === undefined) throw new OrbitError('not_signed_in');
  return currentSettings(account);
}

/** Inside the queue. Stores the change, queues a `settings` sync to the own devices and marks the backup dirty. */
export async function setSettings(core: Core, patch: Partial<PrivacySettings>): Promise<void> {
  const account = await loadAccount(core.store);
  if (account === undefined) throw new OrbitError('not_signed_in');
  const before = currentSettings(account);
  const next: PrivacySettings = {
    readReceipts: typeof patch.readReceipts === 'boolean' ? patch.readReceipts : before.readReceipts,
    typing: typeof patch.typing === 'boolean' ? patch.typing : before.typing,
  };
  if (next.readReceipts === before.readReceipts && next.typing === before.typing && account.settings !== undefined) return;
  let at = core.clock.now();
  for (const { value } of await listJson<OutboxRecord>(core.store, keys.outboxPrefix)) {
    if (value.kind === 'settings' && value.at >= at) at = value.at + 1;
  }
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const entry: OutboxRecord = {
    v: 1,
    id,
    at,
    to: account.username,
    kind: 'settings',
    settings: next,
    legs: [{ target: account.username, syncTo: account.username, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  await core.store.batch([put(keys.account, withBackupDirty(core, { ...account, settings: next }) satisfies AccountRecord), put(keys.outbox(at, id), entry)]);
  core.events.emit('settingsChanged', {});
}
