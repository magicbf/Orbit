import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boot, settle, showConversation, type World } from './conversation-world';

const JPEG = new Uint8Array([0xff, 0xd8, 9]);
let revoked: string[];
let created: number;

beforeEach(() => {
  revoked = [];
  created = 0;
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 40, height: 30, close: () => {} })));
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: () => `blob:test/${(created += 1)}`,
    revokeObjectURL: (u: string) => void revoked.push(u),
  }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: () => {}, drawImage: () => {} } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(((cb: BlobCallback) => cb(new Blob([JPEG]))) as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const photoCalls = (w: World): unknown[][] => w.client.calls.filter((c) => c.method === 'sendPhoto').map((c) => c.args);
const fileInput = (): HTMLInputElement => document.querySelector('input[type=file]') as HTMLInputElement;
const image = (name = 'a.png'): File => new File(['pixels'], name, { type: 'image/png' });

async function open(): Promise<World> {
  const w = await boot();
  await showConversation(w);
  return w;
}

describe('attaching a photo', () => {
  it('the Attach photo button opens an image-only file picker', async () => {
    await open();
    const click = vi.spyOn(fileInput(), 'click');
    expect(fileInput()).toHaveAttribute('accept', 'image/*');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Attach photo' }));
    expect(click).toHaveBeenCalled();
  });

  it('a picked photo opens the preview; Send sends it once with the caption and closes the sheet', async () => {
    const user = userEvent.setup();
    const w = await open();
    await user.upload(fileInput(), image());
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('img')).toHaveAttribute('src', 'blob:test/1');
    await user.type(screen.getByPlaceholderText('Add a caption'), 'Sunset ');
    const send = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Send')!;
    await user.click(send);
    await user.click(send);
    await act(settle);
    expect(photoCalls(w)).toEqual([['bob', { bytes: JPEG, width: 40, height: 30 }, 'Sunset']]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(revoked).toEqual(['blob:test/1']);
  });

  it('Cancel sends nothing and revokes the preview URL', async () => {
    const user = userEvent.setup();
    const w = await open();
    await user.upload(fileInput(), image());
    await screen.findByRole('dialog');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(photoCalls(w)).toEqual([]);
    expect(revoked).toEqual(['blob:test/1']);
  });

  it('pasting an image opens the preview; pasting text does not', async () => {
    const w = await open();
    const box = screen.getByRole('textbox', { name: 'Message bob' });
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => 'hi' } });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.paste(box, { clipboardData: { files: [image('p.png')] } });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(photoCalls(w)).toEqual([]);
  });

  it('a file over 50 MiB shows "This photo is too large."', async () => {
    const user = userEvent.setup();
    await open();
    const big = image();
    Object.defineProperty(big, 'size', { value: 52_428_801 });
    await user.upload(fileInput(), big);
    expect(await screen.findByText('This photo is too large.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("a file that cannot be decoded shows \"This photo can't be opened.\"", async () => {
    const user = userEvent.setup();
    await open();
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('bad')));
    await user.upload(fileInput(), image());
    expect(await screen.findByText("This photo can't be opened.")).toBeInTheDocument();
  });
});

describe('two quick picks', () => {
  it('an older, slower redraw does not replace the newer photo', async () => {
    const user = userEvent.setup();
    await open();
    const slow: { resolve: (b: unknown) => void }[] = [];
    vi.stubGlobal('createImageBitmap', vi.fn((f: File) => new Promise((resolve) => slow.push({ resolve: (b) => resolve(b) })).then((b) => ({ ...(b as object), name: f.name }))));
    let drawn = 0;
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(((cb: BlobCallback) => cb(new Blob([new Uint8Array([0xff, 0xd8, (drawn += 1)])]))) as never);
    void user.upload(fileInput(), image('first.png'));
    await act(settle);
    void user.upload(fileInput(), image('second.png'));
    await act(settle);
    expect(slow).toHaveLength(2);
    await act(async () => slow[1]!.resolve({ width: 20, height: 20, close: () => {} }));
    await act(settle);
    expect(drawn).toBe(1);
    await act(async () => slow[0]!.resolve({ width: 10, height: 10, close: () => {} }));
    await act(settle);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const img = screen.getByRole('dialog').querySelector('img')!;
    expect(img).toHaveAttribute('src', 'blob:test/1');
    expect(created).toBe(1);
  });
});
