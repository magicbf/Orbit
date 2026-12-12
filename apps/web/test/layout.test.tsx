import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockViewport } from '../src/test-support/viewport';
import { AppFrame } from '../src/ui/layout/AppFrame';
import { useKeyboardInset, useLayout } from '../src/ui/layout/useLayout';

afterEach(() => {
  vi.unstubAllGlobals();
});

const PHONE = 390;
const TABLET = 820;
const DESKTOP = 1280;

function List(): JSX.Element {
  return <h2>All chats</h2>;
}

let mounts = 0;

/** A conversation with local state, to see whether it survives a layout change. */
function Conversation(): JSX.Element {
  const [draft, setDraft] = useState('');
  useEffect(() => {
    mounts += 1;
  }, []);
  return (
    <section aria-label="Conversation with maya">
      <label>
        Message
        <input value={draft} onChange={(e) => setDraft(e.target.value)} />
      </label>
    </section>
  );
}

function Details(): JSX.Element {
  return <h2>About maya</h2>;
}

function frame(route: string, ui: ReactNode) {
  return <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>;
}

function navNames(nav: HTMLElement): string[] {
  return within(nav)
    .getAllByRole('link')
    .map((a) => a.textContent ?? '');
}

describe('useLayout', () => {
  it('is phone under 700, tablet from 700 to 1200 and desktop over 1200, and follows changes', () => {
    const vp = mockViewport(PHONE);
    const { result } = renderHook(() => useLayout());
    expect(result.current).toBe('phone');
    vp.resize(699);
    expect(result.current).toBe('phone');
    vp.resize(700);
    expect(result.current).toBe('tablet');
    vp.resize(1200);
    expect(result.current).toBe('tablet');
    vp.resize(1201);
    expect(result.current).toBe('desktop');
    vp.resize(PHONE);
    expect(result.current).toBe('phone');
  });

  it('useKeyboardInset reports how much of the layout viewport the on-screen keyboard covers', () => {
    const target = new EventTarget();
    const vv = Object.assign(target, { height: 800, offsetTop: 0 });
    vi.stubGlobal('visualViewport', vv);
    vi.stubGlobal('innerHeight', 800);
    const { result } = renderHook(() => useKeyboardInset());
    expect(result.current).toBe(0);
    act(() => {
      vv.height = 460;
      vv.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toBe(340);
    act(() => {
      vv.height = 800;
      vv.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toBe(0);
  });
});

describe('useKeyboardInset and pinch zoom', () => {
  function fakeViewport(init: { height: number; scale: number }) {
    const vv = Object.assign(new EventTarget(), { height: init.height, offsetTop: 0, scale: init.scale });
    vi.stubGlobal('visualViewport', vv);
    vi.stubGlobal('innerHeight', 800);
    const set = (next: Partial<{ height: number; scale: number; offsetTop: number }>, type = 'resize') =>
      act(() => {
        Object.assign(vv, next);
        vv.dispatchEvent(new Event(type));
      });
    return set;
  }

  it('reports no keyboard while the page is pinch-zoomed', () => {
    const set = fakeViewport({ height: 800, scale: 1 });
    const { result } = renderHook(() => useKeyboardInset());
    // 2x zoom halves the visual viewport: that is not a keyboard.
    set({ scale: 2, height: 400 });
    expect(result.current).toBe(0);
    set({ offsetTop: 200 }, 'scroll');
    expect(result.current).toBe(0);
  });

  it('still reports a real keyboard at scale 1, and recomputes when the zoom returns to 1', () => {
    const set = fakeViewport({ height: 400, scale: 2 });
    const { result } = renderHook(() => useKeyboardInset());
    expect(result.current).toBe(0);
    set({ scale: 1, height: 800 });
    expect(result.current).toBe(0);
    set({ height: 480 });
    expect(result.current).toBe(320);
    set({ scale: 1.5, height: 320 });
    expect(result.current).toBe(0);
    set({ scale: 1, height: 480 });
    expect(result.current).toBe(320);
  });
});

describe('<AppFrame />', () => {
  it('on a phone the frame carries data-keyboard and --keyboard-inset while the keyboard covers the page, and drops them after', () => {
    mockViewport(PHONE);
    const vv = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
    vi.stubGlobal('visualViewport', vv);
    vi.stubGlobal('innerHeight', 800);
    const { container } = render(frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} />));
    const el = container.querySelector<HTMLElement>('.frame');
    expect(el).not.toBeNull();
    expect(el).not.toHaveAttribute('data-keyboard');
    act(() => {
      vv.height = 460;
      vv.dispatchEvent(new Event('resize'));
    });
    expect(el).toHaveAttribute('data-keyboard');
    expect(el?.style.getPropertyValue('--keyboard-inset')).toBe('340px');
    act(() => {
      vv.height = 800;
      vv.dispatchEvent(new Event('resize'));
    });
    expect(el).not.toHaveAttribute('data-keyboard');
    expect(el?.style.getPropertyValue('--keyboard-inset')).toBe('');
  });

  it('phone shows only the list until a conversation is open, then only the conversation with a back control', () => {
    mockViewport(PHONE);
    const { rerender } = render(frame('/', <AppFrame list={<List />} main={null} details={<Details />} />));
    expect(screen.getByRole('heading', { name: 'All chats' })).toBeInTheDocument();
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'About maya' })).not.toBeInTheDocument();
    // The bottom tab bar, no rail.
    expect(navNames(screen.getByRole('navigation', { name: 'Main' }))).toEqual(['Chats', 'Requests', 'Devices', 'Settings']);

    rerender(frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} details={<Details />} />));
    expect(screen.queryByRole('heading', { name: 'All chats' })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
    const main = screen.getByRole('main');
    expect(within(main).getByRole('region', { name: 'Conversation with maya' })).toBeInTheDocument();
    expect(within(main).getByRole('link', { name: 'Back to chats' })).toHaveAttribute('href', '/');

    // Details open as a full-screen sheet: the only thing shown.
    rerender(
      frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} details={<Details />} detailsOpen />),
    );
    expect(screen.getByRole('heading', { name: 'About maya' })).toBeInTheDocument();
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'All chats' })).not.toBeInTheDocument();
  });

  it('tablet shows rail, list and conversation and slides details in on demand', () => {
    mockViewport(TABLET);
    const ui = (open: boolean) =>
      frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} details={<Details />} detailsOpen={open} />);
    const { rerender, container } = render(ui(false));
    expect(navNames(screen.getByRole('navigation', { name: 'Main' }))).toEqual(['Chats', 'Devices', 'Settings']);
    expect(container.querySelector('.frame__rail')).not.toBeNull();
    expect(container.querySelector('.frame__tabbar')).toBeNull();
    expect(screen.getByRole('heading', { name: 'All chats' })).toBeInTheDocument();
    expect(within(screen.getByRole('main')).getByRole('region', { name: 'Conversation with maya' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Back to chats' })).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();

    rerender(ui(true));
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(within(details).getByRole('heading', { name: 'About maya' })).toBeInTheDocument();
    expect(details).toHaveClass('frame__details--open');
    // The list and conversation stay on screen beside the sliding panel.
    expect(screen.getByRole('heading', { name: 'All chats' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toBeInTheDocument();
  });

  it('desktop shows all four columns', () => {
    mockViewport(DESKTOP);
    const { container } = render(
      frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} details={<Details />} />),
    );
    expect(container.querySelector('.frame')).toHaveClass('frame--desktop');
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'All chats' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Details' })).toBeInTheDocument();
    expect(container.querySelectorAll('.frame__rail, .frame__list, .frame__main, .frame__details')).toHaveLength(4);
  });

  it('resizing across a breakpoint switches layout without remounting the conversation', async () => {
    const vp = mockViewport(PHONE);
    mounts = 0;
    const user = userEvent.setup();
    const { container } = render(
      frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} details={<Details />} />),
    );
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'half a thought');
    expect(container.querySelector('.frame')).toHaveClass('frame--phone');

    vp.resize(TABLET);
    expect(container.querySelector('.frame')).toHaveClass('frame--tablet');
    vp.resize(DESKTOP);
    expect(container.querySelector('.frame')).toHaveClass('frame--desktop');
    vp.resize(PHONE);
    expect(container.querySelector('.frame')).toHaveClass('frame--phone');

    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('half a thought');
    expect(mounts).toBe(1);
  });

  it('the tab bar exposes Chats, Requests, Devices, Settings and the rail all but Requests with aria-current', () => {
    const vp = mockViewport(PHONE);
    const { unmount } = render(frame('/devices', <AppFrame list={<List />} main={null} />));
    const tabs = screen.getByRole('navigation', { name: 'Main' });
    expect(navNames(tabs)).toEqual(['Chats', 'Requests', 'Devices', 'Settings']);
    expect(within(tabs).getByRole('link', { name: 'Devices' })).toHaveAttribute('aria-current', 'page');
    expect(within(tabs).getByRole('link', { name: 'Chats' })).not.toHaveAttribute('aria-current');
    unmount();

    vp.resize(TABLET);
    render(frame('/chats/maya', <AppFrame list={<List />} main={<Conversation />} />));
    const rail = screen.getByRole('navigation', { name: 'Main' });
    expect(navNames(rail)).toEqual(['Chats', 'Devices', 'Settings']);
    // A conversation belongs to Chats.
    expect(within(rail).getByRole('link', { name: 'Chats' })).toHaveAttribute('aria-current', 'page');
    expect(within(rail).getByRole('link', { name: 'Settings' })).not.toHaveAttribute('aria-current');
    for (const link of within(rail).getAllByRole('link')) expect(link).toHaveClass('frame__nav-item');
  });

  it('takes the layout from the prop over the viewport', () => {
    mockViewport(PHONE);
    const { container } = render(frame('/', <AppFrame list={<List />} main={null} layout="desktop" />));
    expect(container.querySelector('.frame')).toHaveClass('frame--desktop');
  });
});
