import { describe, expect, it } from 'vitest';
import { TIMING } from '../src/index';

describe('TIMING', () => {
  it('has the fixed values of the plan', () => {
    expect(TIMING.initialOneTimePreKeys).toBe(100);
    expect(TIMING.preKeyLowWater).toBe(20);
    expect(TIMING.preKeyTopUp).toBe(80);
    expect(TIMING.signedPreKeyRotateMs).toBe(604_800_000);
    expect(TIMING.upkeepIntervalMs).toBe(21_600_000);
    expect(TIMING.retiredSignedPreKeyKeepMs).toBe(2_678_400_000);
    expect(TIMING.ackBatch).toBe(100);
    expect(TIMING.outboxRetryBaseMs).toBe(5000);
    expect(TIMING.outboxRetryMaxMs).toBe(300_000);
    expect(TIMING.queueFullMinWaitMs).toBe(60_000);
    expect(TIMING.staleRetries).toBe(3);
    expect(TIMING.maxHeldPerContact).toBe(10);
    expect(TIMING.maxOpenRequests).toBe(50);
    expect(TIMING.maxRequestMessages).toBe(20);
    expect(TIMING.reconnectBaseMs).toBe(1000);
    expect(TIMING.reconnectMaxMs).toBe(30_000);
    expect(TIMING.stableConnectionMs).toBe(10_000);
    expect(TIMING.readyTimeoutMs).toBe(10_000);
    expect(TIMING.seenTtlMs).toBe(2_592_000_000);
  });

  it('has the message length and padding values', () => {
    expect(TIMING.maxTextUnits).toBe(8000);
    expect(TIMING.paddingBlock).toBe(256);
  });

  it('has the close codes', () => {
    expect(TIMING.closeReplaced).toBe(4000);
    expect(TIMING.closeSignedOut).toEqual([4001, 4002]);
  });
});
