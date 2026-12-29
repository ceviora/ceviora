/**
 * useWatchAfterClose: a dialog closes onto the control that opened it, and that control may go with the answer. The
 * dialog's own hand-back of the focus must not stop the watch (it is a focus change that the person did not make).
 */
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useWatchAfterClose } from '@/app/lib/a11y/busy-action';

afterEach(cleanup);

type Api = {
  close: () => void;
  closeSlowly: () => void;
  removeTrigger: () => void;
};

function Harness({ expose }: { expose: (api: Api) => void }) {
  const [open, setOpen] = useState(true);
  const [trigger, setTrigger] = useState(true);
  const heading = useRef<HTMLHeadingElement>(null);
  useWatchAfterClose(open, () => heading.current);
  expose({
    // what the dialog does on close: the focus goes back to the control that opened it
    close: () => {
      setOpen(false);
      document.getElementById('trigger')?.focus();
    },
    // a dialog with a leave transition: the hand-back comes a moment after the close
    closeSlowly: () => {
      setOpen(false);
      setTimeout(() => document.getElementById('trigger')?.focus(), 30);
    },
    removeTrigger: () => setTrigger(false),
  });
  return (
    <main>
      <h1>Page</h1>
      <h2 ref={heading}>Members</h2>
      <input aria-label="other" />
      {trigger && (
        <button id="trigger" type="button">
          open
        </button>
      )}
    </main>
  );
}

const setup = () => {
  let api!: Api;
  render(<Harness expose={a => (api = a)} />);
  return () => api;
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('useWatchAfterClose', () => {
  it('the control that the dialog gave the focus back to goes later: the fallback takes it', async () => {
    const api = setup();
    act(() => api().close());
    expect(document.activeElement).toBe(document.getElementById('trigger'));
    await act(async () => void (await wait(250)));
    act(() => api().removeTrigger());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Members' })
      )
    );
  });

  it('the control is already gone when the watch starts: the fallback takes the focus', async () => {
    const api = setup();
    act(() => {
      api().close();
      api().removeTrigger();
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Members' })
      )
    );
  });

  it('the person moved the focus on: it stays there when the control goes', async () => {
    const api = setup();
    act(() => api().close());
    await act(async () => void (await wait(250)));
    screen.getByLabelText('other').focus();
    act(() => api().removeTrigger());
    await act(async () => void (await wait(50)));
    expect(document.activeElement).toBe(screen.getByLabelText('other'));
  });

  it('nothing moves while the dialog is still open', async () => {
    const api = setup();
    act(() => api().removeTrigger());
    await act(async () => void (await wait(250)));
    expect(document.activeElement).toBe(document.body);
  });

  it('a dialog that hands the focus back a moment after it closed (a transition) does not stop the watch', async () => {
    const api = setup();
    act(() => {
      api().closeSlowly();
    });
    await act(async () => void (await wait(60)));
    expect(document.activeElement).toBe(document.getElementById('trigger'));
    await act(async () => void (await wait(150)));
    act(() => api().removeTrigger());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Members' })
      )
    );
  });

  it('when the screen goes away the watch goes with it: a focus lost afterwards is not sent to a heading', async () => {
    function Outer() {
      const [shown, setShown] = useState(true);
      return (
        <div>
          <h1>Elsewhere</h1>
          <button type="button" onClick={() => setShown(false)}>
            leave
          </button>
          {shown && <Harness expose={a => (api = a)} />}
        </div>
      );
    }
    let api!: Api;
    render(<Outer />);
    act(() => api.close());
    await act(async () => void (await wait(250)));
    const trigger = document.getElementById('trigger')!;
    trigger.focus();
    // the screen goes with the control that has the focus
    act(() => screen.getByRole('button', { name: 'leave' }).click());
    await act(async () => void (await wait(50)));
    expect(trigger.isConnected).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});
