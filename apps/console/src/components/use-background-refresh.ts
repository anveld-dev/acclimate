import { useEffect, useRef } from 'react';

/** Read-only screens update quietly; editing and open overlays always take priority. */
export function useBackgroundRefresh(
  refresh: () => Promise<unknown>,
  {
    enabled,
    interval = 15_000,
    allowButtonFocus = false,
    allowScroll = false,
  }: {
    enabled: boolean;
    interval?: number;
    allowButtonFocus?: boolean;
    allowScroll?: boolean;
  },
) {
  const latest = useRef(refresh);
  latest.current = refresh;
  const allowButtonFocusRef = useRef(allowButtonFocus);
  allowButtonFocusRef.current = allowButtonFocus;
  const allowScrollRef = useRef(allowScroll);
  allowScrollRef.current = allowScroll;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const running = useRef(false);
  const runRefreshRef = useRef<() => Promise<void>>(undefined);
  runRefreshRef.current = async () => {
    if (
      !enabledRef.current ||
      running.current ||
      document.hidden ||
      (!allowScrollRef.current && window.scrollY > 0)
    )
      return;
    if (
      document.querySelector(
        '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
      )
    )
      return;
    if (
      document.activeElement?.closest(
        `input, textarea, select, ${allowButtonFocusRef.current ? '' : 'button,'} [contenteditable="true"], [role="combobox"]`,
      )
    )
      return;
    running.current = true;
    try {
      await latest.current();
    } catch {
      // Keep the current screen; the next interval or focus retries the read.
    } finally {
      running.current = false;
    }
  };

  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void runRefreshRef.current?.();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => void runRefreshRef.current?.(), interval);
    return () => clearInterval(timer);
  }, [enabled, interval]);
}
