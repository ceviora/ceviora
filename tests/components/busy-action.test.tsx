/**
 * useBusyAction / useRestoreFocus: the control keeps the focus while the action is out (aria-disabled, a second press
 * is ignored) and gets it back when the focus was lost (WCAG 2.4.3).
 */
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  arrivalFocusRef,
  restoreFocus,
  requestHeadingFocus,
  useBusyAction,
  useRestoreFocus,
} from '@/app/lib/a11y/busy-action';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Harness({
  work,
  vanishes = false,
}: {
  work: () => Promise<unknown>;
  vanishes?: boolean;
}) {
  const [gone, setGone] = useState(false);
  const target = useRef<HTMLParagraphElement>(null);
  const { busy, run, buttonProps } = useBusyAction({ fallbackRef: target });
  return (
    <div>
      <p ref={target} tabIndex={-1}>
        result
      </p>
      {!gone && (
        <button
          type="button"
          {...buttonProps}
          onClick={e =>
            void run(async () => {
              await work();
              if (vanishes) setGone(true);
            }, e)
          }
        >
          {busy ? 'sending' : 'send'}
        </button>
      )}
    </div>
  );
}

describe('useBusyAction', () => {
  it('while busy the button is aria-disabled, not disabled, and a second press is ignored', async () => {
    const d = deferred<void>();
    const work = vi.fn().mockReturnValue(d.promise);
    render(<Harness work={work} />);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await waitFor(() =>
      expect(button).toHaveAttribute('aria-disabled', 'true')
    );
    expect(button).not.toBeDisabled();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(work).toHaveBeenCalledTimes(1);
    d.resolve();
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('gives the focus back to the pressed button when the page took it', async () => {
    const d = deferred<void>();
    render(<Harness work={() => d.promise} />);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled'));
    button.blur();
    expect(document.activeElement).toBe(document.body);
    d.resolve();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('leaves the focus alone when the person has moved it', async () => {
    const d = deferred<void>();
    render(
      <>
        <Harness work={() => d.promise} />
        <input aria-label="other" />
      </>
    );
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled'));
    const other = screen.getByLabelText('other');
    other.focus();
    d.resolve();
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    await new Promise(r => setTimeout(r, 20));
    expect(document.activeElement).toBe(other);
  });

  it('moves the focus to the fallback when the pressed button is gone', async () => {
    const d = deferred<void>();
    render(<Harness work={() => d.promise} vanishes />);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled'));
    d.resolve();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText('result'))
    );
  });

  it('clears the busy state and lets the next press through after the work throws', async () => {
    const work = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined);
    const errors: unknown[] = [];
    const onError = (e: PromiseRejectionEvent | Event) => errors.push(e);
    function Throwing() {
      const { busy, run } = useBusyAction();
      return (
        <button
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => void run(work).catch(() => undefined)}
        >
          go
        </button>
      );
    }
    window.addEventListener('unhandledrejection', onError);
    render(<Throwing />);
    const button = screen.getByRole('button');
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(button);
    await waitFor(() => expect(work).toHaveBeenCalledTimes(2));
    window.removeEventListener('unhandledrejection', onError);
    expect(errors).toHaveLength(0);
  });
});

function Restore({ busy, vanishes }: { busy: boolean; vanishes?: boolean }) {
  const ref = useRef<HTMLSelectElement>(null);
  const fallback = useRef<HTMLParagraphElement>(null);
  useRestoreFocus(busy, ref, fallback);
  return (
    <div>
      <p ref={fallback} tabIndex={-1}>
        fallback
      </p>
      {!vanishes && (
        <select aria-label="pick" ref={ref} disabled={busy}>
          <option>a</option>
        </select>
      )}
    </div>
  );
}

describe('useRestoreFocus', () => {
  it('puts the focus back on the control that had it when busy ends', async () => {
    const { rerender } = render(<Restore busy={false} />);
    const select = screen.getByLabelText('pick');
    select.focus();
    rerender(<Restore busy />);
    select.blur(); // a disabled control drops the focus to the page
    rerender(<Restore busy={false} />);
    await waitFor(() => expect(document.activeElement).toBe(select));
  });

  it('does not take the focus when the control did not have it', async () => {
    const { rerender } = render(<Restore busy={false} />);
    rerender(<Restore busy />);
    rerender(<Restore busy={false} />);
    await new Promise(r => setTimeout(r, 20));
    expect(document.activeElement).toBe(document.body);
  });

  it('uses the fallback when the control is gone', async () => {
    const { rerender } = render(<Restore busy={false} />);
    screen.getByLabelText('pick').focus();
    rerender(<Restore busy />);
    rerender(<Restore busy={false} vanishes />);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText('fallback'))
    );
  });
});

describe('focus lost after the action is over', () => {
  it('a reload that removes the pressed button later still sends the focus to the fallback', async () => {
    function Late() {
      const [gone, setGone] = useState(false);
      const target = useRef<HTMLParagraphElement>(null);
      const { run, buttonProps } = useBusyAction({ fallbackRef: target });
      return (
        <div>
          <p ref={target} tabIndex={-1}>
            result
          </p>
          {!gone && (
            <button
              type="button"
              {...buttonProps}
              onClick={e =>
                void run(async () => {
                  // the answer is in, the list reloads a moment later (not awaited, as in useInbox)
                  setTimeout(() => setGone(true), 60);
                }, e)
              }
            >
              ack
            </button>
          )}
        </div>
      );
    }
    render(<Late />);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await new Promise(r => setTimeout(r, 20));
    expect(document.activeElement).toBe(button);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText('result'))
    );
  });

  it('stops watching once the person moved the focus on their own', async () => {
    function Late() {
      const [gone, setGone] = useState(false);
      const target = useRef<HTMLParagraphElement>(null);
      const { run, buttonProps } = useBusyAction({ fallbackRef: target });
      return (
        <div>
          <p ref={target} tabIndex={-1}>
            result
          </p>
          <input aria-label="other" />
          {!gone && (
            <button
              type="button"
              {...buttonProps}
              onClick={e =>
                void run(async () => {
                  setTimeout(() => setGone(true), 60);
                }, e)
              }
            >
              ack
            </button>
          )}
        </div>
      );
    }
    render(<Late />);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await new Promise(r => setTimeout(r, 20));
    screen.getByLabelText('other').focus();
    await new Promise(r => setTimeout(r, 120));
    expect(document.activeElement).toBe(screen.getByLabelText('other'));
  });

  it('with no fallback at all the page heading takes the focus', async () => {
    function Bare() {
      const [gone, setGone] = useState(false);
      const { run, buttonProps } = useBusyAction();
      return (
        <main>
          <h1>Page</h1>
          {!gone && (
            <button
              type="button"
              {...buttonProps}
              onClick={e =>
                void run(async () => {
                  setTimeout(() => setGone(true), 30);
                }, e)
              }
            >
              go
            </button>
          )}
        </main>
      );
    }
    render(<Bare />);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Page' })
      )
    );
  });
});

describe('arrivalFocusRef', () => {
  it('focuses the headings that mount right after requestHeadingFocus (the loading one, then the real one)', () => {
    requestHeadingFocus();
    const { unmount } = render(<h1 ref={arrivalFocusRef}>Projects</h1>);
    expect(document.activeElement).toBe(screen.getByRole('heading'));
    unmount();
    render(<h1 ref={arrivalFocusRef}>Real</h1>);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Real' })
    );
  });

  it('does nothing when no success asked for it', async () => {
    vi.resetModules();
    const fresh = await import('@/app/lib/a11y/busy-action');
    render(<h1 ref={fresh.arrivalFocusRef}>Projects</h1>);
    expect(document.activeElement).toBe(document.body);
  });
});

/** A pressed button whose run is over at once; the test removes things from the page by hand afterwards */
function Watched({
  expose,
  withInput = false,
}: {
  expose: (api: { removeButton: () => void; removeInput: () => void }) => void;
  withInput?: boolean;
}) {
  const [button, setButton] = useState(true);
  const [input, setInput] = useState(withInput);
  const target = useRef<HTMLParagraphElement>(null);
  const { run, buttonProps } = useBusyAction({ fallbackRef: target });
  expose({
    removeButton: () => setButton(false),
    removeInput: () => setInput(false),
  });
  return (
    <main>
      <h1>Page</h1>
      <p ref={target} tabIndex={-1}>
        fallback
      </p>
      {input && <input aria-label="other" />}
      {button && (
        <button
          type="button"
          {...buttonProps}
          onClick={e => void run(async () => undefined, e)}
        >
          go
        </button>
      )}
    </main>
  );
}

describe('how the watch stops', () => {
  const setup = (withInput = false) => {
    let api!: { removeButton: () => void; removeInput: () => void };
    const view = render(
      <Watched withInput={withInput} expose={a => (api = a)} />
    );
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.click(button);
    return { api: () => api, button, view };
  };
  const settle = () => act(async () => void (await Promise.resolve()));

  it('stops when the person moves the focus: removing the element they moved to, then the button, sends the focus nowhere', async () => {
    const { api, button } = setup(true);
    await settle();
    await new Promise(r => setTimeout(r, 10));
    screen.getByLabelText('other').focus();
    // the element they moved to goes first: the focus is lost, and a live watch would send it back to the button
    act(() => api().removeInput());
    await settle();
    expect(document.activeElement).toBe(document.body);
    act(() => api().removeButton());
    await settle();
    expect(button.isConnected).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it('stops after five seconds', async () => {
    vi.useFakeTimers();
    const { api } = setup();
    // (first the end of the run and its render, so the watch has started; then its five seconds)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5001);
    });
    expect(document.activeElement).toBe(screen.getByRole('button'));
    act(() => api().removeButton());
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('still watches just before the five seconds are over', async () => {
    vi.useFakeTimers();
    const { api } = setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4800);
    });
    act(() => api().removeButton());
    await settle();
    expect(document.activeElement).toBe(screen.getByText('fallback'));
  });

  it('stops when the component is unmounted: a focus lost afterwards does not go to the page heading', async () => {
    function Host() {
      const [shown, setShown] = useState(true);
      return (
        <main>
          <h1>Page</h1>
          <button type="button" onClick={() => setShown(false)}>
            unmount
          </button>
          {shown && <Watched expose={() => {}} />}
        </main>
      );
    }
    render(<Host />);
    const go = screen.getByRole('button', { name: 'go' });
    go.focus();
    fireEvent.click(go);
    await act(async () => void (await Promise.resolve()));
    await new Promise(r => setTimeout(r, 10));
    // (a click on the other button would stop the watch itself: take the focus off by script, then unmount)
    fireEvent.click(screen.getByRole('button', { name: 'unmount' }));
    await act(async () => void (await Promise.resolve()));
    expect(document.activeElement).not.toBe(
      screen.getAllByRole('heading', { name: 'Page' })[0]
    );
    expect(document.activeElement).toBe(document.body);
  });

  it.each([
    ['a click on the page', () => fireEvent.pointerDown(document.body)],
    ['a key', () => fireEvent.keyDown(document.body, { key: 'Tab' })],
  ])(
    'stops on %s: the focus that drops afterwards stays dropped',
    async (_n, act1) => {
      const { api, button } = setup();
      await settle();
      await new Promise(r => setTimeout(r, 10));
      act1();
      button.blur();
      act(() => api().removeButton());
      await settle();
      expect(document.activeElement).toBe(document.body);
    }
  );
});

describe('restoreFocus', () => {
  it('goes on to the fallback when the control cannot take the focus after all', () => {
    const target = document.createElement('button');
    const fallback = document.createElement('p');
    fallback.tabIndex = -1;
    document.body.append(target, fallback);
    target.focus = vi.fn();
    restoreFocus(target, fallback);
    expect(document.activeElement).toBe(fallback);
    target.remove();
    fallback.remove();
  });

  it('moves nothing while the focus is on another connected, enabled element', () => {
    const target = document.createElement('button');
    const fallback = document.createElement('p');
    fallback.tabIndex = -1;
    const other = document.createElement('button');
    document.body.append(target, fallback, other);
    other.focus();
    restoreFocus(target, fallback);
    expect(document.activeElement).toBe(other);
    restoreFocus(null, fallback);
    expect(document.activeElement).toBe(other);
    target.remove();
    fallback.remove();
    other.remove();
  });
});
