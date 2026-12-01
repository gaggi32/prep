// "Get them from a website" opens Prep's browser at once. This window stays
// where it is: what is found comes to New pack.

import { useState } from 'react';

import { openBrowser, useSite } from '@/lib/site/site';

export function OpenWebsite({ children }: { children: string }) {
  const isSearching = useSite().scan?.state === 'running';
  const [state, setState] = useState<'opening' | 'failed' | null>(null);

  function open() {
    setState('opening');
    openBrowser().then(
      () => setState(null),
      () => setState('failed'),
    );
  }

  return (
    <>
      <button type="button" className="si-link" disabled={state === 'opening'} onClick={open}>
        {children}
      </button>
      {isSearching && <span className="si-live fx-appear">searching</span>}
      {state === 'failed' && (
        <span className="rt-rust fx-appear" role="alert">
          {' '}
          The browser could not be opened.
        </span>
      )}
    </>
  );
}
