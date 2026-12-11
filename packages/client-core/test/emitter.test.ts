import { describe, expect, it } from 'vitest';
import { Emitter } from '../src/index';

interface Ev {
  a: { n: number };
  b: { s: string };
}

describe('Emitter', () => {
  it('runs handlers in registration order', () => {
    const em = new Emitter<Ev>();
    const seen: string[] = [];
    em.on('a', () => seen.push('1'));
    em.on('a', () => seen.push('2'));
    em.on('b', () => seen.push('b'));
    em.emit('a', { n: 1 });
    expect(seen).toEqual(['1', '2']);
  });

  it('passes the payload', () => {
    const em = new Emitter<Ev>();
    let got = -1;
    em.on('a', (e) => {
      got = e.n;
    });
    em.emit('a', { n: 7 });
    expect(got).toBe(7);
  });

  it('unsubscribe stops one handler only', () => {
    const em = new Emitter<Ev>();
    const seen: string[] = [];
    const off = em.on('a', () => seen.push('1'));
    em.on('a', () => seen.push('2'));
    off();
    em.emit('a', { n: 1 });
    expect(seen).toEqual(['2']);
    off();
  });

  it('a throwing handler does not stop the others and emit never throws', () => {
    const em = new Emitter<Ev>();
    const seen: string[] = [];
    em.on('a', () => {
      throw new Error('boom');
    });
    em.on('a', () => seen.push('2'));
    expect(() => em.emit('a', { n: 1 })).not.toThrow();
    expect(seen).toEqual(['2']);
  });

  it('a handler that unsubscribes itself does not skip the next one', () => {
    const em = new Emitter<Ev>();
    const seen: string[] = [];
    const off = em.on('a', () => {
      seen.push('1');
      off();
    });
    em.on('a', () => seen.push('2'));
    em.emit('a', { n: 1 });
    em.emit('a', { n: 2 });
    expect(seen).toEqual(['1', '2', '2']);
  });

  it('emitting with no handlers is fine', () => {
    expect(() => new Emitter<Ev>().emit('b', { s: 'x' })).not.toThrow();
  });
});
