// What the browser extension wants of the main window: to be approved, or Web
// imports shown. Rust keeps both, because the window may only be starting.

import { listen } from '@tauri-apps/api/event';
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';

import { ask } from '@/components/Dialogs';
import { answerBrowser, browserNews } from '@/lib/app/browser';
import { asApiError } from '@/lib/store/errors';

/** The question on the screen: never asked twice. */
let asking: string | null = null;

async function answer(id: string) {
  if (asking === id) return;
  asking = id;
  // Enter says no: the question comes up by itself, maybe while typing.
  const yes = await ask.confirm(
    'Prep’s browser extension wants to connect. It can add files you choose to Web imports. It can’t see your packs or files, change settings or start Claude. Allow it only if you have just clicked Connect in the extension.',
    { ok: 'allow', cancel: 'don’t allow', safe: true },
  );
  try {
    await answerBrowser(id, yes);
  } catch (err) {
    // It stopped waiting. Only worth saying to someone who said yes.
    if (yes) await ask.confirm(asApiError(err).message);
  }
}

export function BrowserNews() {
  const navigate = useNavigate();
  // It is another function after each move to another screen.
  const go = useRef(navigate);
  useEffect(() => {
    go.current = navigate;
  });
  useEffect(() => {
    // Reading the news takes it from Rust, so an answer always counts. Begun
    // anew with each move, this lost the one that was on its way at a start.
    const look = async () => {
      const news = await browserNews();
      if (news.show) void go.current('/packs/imports');
      if (news.question) await answer(news.question.id);
    };
    const safely = () => void look().catch(() => {});
    const off = listen('browser-news', safely);
    // Once listening, so that nothing falls in between.
    void off.then(safely).catch(() => {});
    return () => void off.then((f) => f()).catch(() => {});
  }, []);
  return null;
}
