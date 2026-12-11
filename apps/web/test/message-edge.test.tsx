import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import componentsCss from '../src/styles/components.css?raw';
import { boot, clock, MINUTE, NOW, showConversation } from './conversation-world';

// Review Focus 5: hostile text in bubbles.

/** The declarations of the stylesheet rule whose selector is exactly `sel` (alone or first of a list), or ''. */
const rule = (sel: string): string => new RegExp(`^${sel.replaceAll('.', '\\.')}\\s*(?:,[^{}]*)?\\{([^}]*)\\}`, 'm').exec(componentsCss)?.[1] ?? '';

const bubbleText = (article: HTMLElement): HTMLElement => article.querySelector<HTMLElement>('.bubble__text')!;

async function withOne(body: string, direction: 'in' | 'out' = 'in') {
  const w = await boot(({ client }) => client.seed('bob', [{ direction, body }]));
  await showConversation(w);
  return screen.getAllByRole('article')[0]!;
}

describe('message edge cases', () => {
  it('text that looks like HTML or a link renders as literal text', async () => {
    const body = '<b>bold</b> <a href="https://evil.example">click</a> &lt;3 https://example.com <img src=x onerror=alert(1)>';
    const article = await withOne(body);
    const text = bubbleText(article);
    expect(text.textContent).toBe(body);
    expect(text.children).toHaveLength(0);
    expect(article.querySelector('a, b, img')).toBeNull();
    expect(within(article).queryByRole('link')).not.toBeInTheDocument();
  });

  it('a 300-character unbroken word wraps inside the bubble', async () => {
    const word = 'x'.repeat(300);
    const article = await withOne(word, 'out');
    expect(bubbleText(article).textContent).toBe(word);
    const text = rule('.bubble__text');
    expect(text).toMatch(/overflow-wrap:\s*anywhere/);
    expect(text).toMatch(/white-space:\s*pre-wrap/);
    // The bubble itself may shrink below its content's width.
    expect(rule('.bubble')).toMatch(/min-width:\s*0/);
    expect(rule('.bubble')).toMatch(/max-width:/);
  });

  it('RTL text sets dir="auto"', async () => {
    const article = await withOne('مرحبا بالعالم');
    expect(bubbleText(article)).toHaveAttribute('dir', 'auto');
  });

  it('emoji with joiners and combining marks render intact', async () => {
    const body = 'family 👩‍👩‍👧‍👦 flag 🏳️‍🌈 café é Z͑ͫ̓ 🤦🏽‍♀️';
    const article = await withOne(body);
    expect(bubbleText(article).textContent).toBe(body);
  });

  it('newlines in a message show as line breaks', async () => {
    const article = await withOne('one\ntwo\n\nfour');
    expect(bubbleText(article).textContent).toBe('one\ntwo\n\nfour');
    expect(article.querySelector('br')).toBeNull();
  });

  it('an 8 000-unit message renders in full', async () => {
    const body = `${'lorem ipsum '.repeat(666)}12345678`;
    expect(body.length).toBe(8000);
    const article = await withOne(body);
    expect(bubbleText(article).textContent).toBe(body);
    expect(bubbleText(article).textContent).toHaveLength(8000);
  });

  it('bubbles carry accessible names "You, 18:33, sent" / "<name>, 18:31"', async () => {
    const at1831 = new Date(2026, 11, 10, 18, 31).getTime();
    const at1833 = new Date(2026, 11, 10, 18, 33).getTime();
    expect(at1833 - at1831).toBe(2 * MINUTE);
    expect(at1833).toBeLessThan(NOW);
    const w = await boot(({ client, at }) => {
      at(at1831);
      client.seed('bob', [{ direction: 'in', body: 'Are we still on for the gallery tonight?' }]);
      at(at1833);
      client.seed('bob', [{ direction: 'out', body: 'Yes! Sending you the tickets now' }]);
    });
    await showConversation(w);
    expect(screen.getByRole('article', { name: `bob, ${clock(at1831)}` })).toHaveTextContent('Are we still on');
    expect(screen.getByRole('article', { name: `You, ${clock(at1833)}, sent` })).toHaveTextContent('Yes! Sending');
    // The visible time is inside the bubble (on its opaque surface), never on the sky.
    const mine = screen.getByRole('article', { name: `You, ${clock(at1833)}, sent` });
    expect(mine.querySelector('time')).toHaveTextContent(clock(at1833));
  });
});
