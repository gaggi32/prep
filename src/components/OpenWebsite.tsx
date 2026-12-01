// "Get them from a website" opens Prep's browser at once. This window stays
// where it is: what is found comes to New pack.

import { useState } from 'react';

import { IconGlobe } from '@/components/Icons';
import { openBrowser, useSite } from '@/lib/site/site';

/** `button`: beside other buttons. Else it is a link in a text. */
export function OpenWebsite({ children, button = false }: { children: string; button?: boolean }) {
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
      <button type="button" className={button ? 'rt-btn rt-btn--sm' : 'si-link'} disabled={state === 'opening'} onClick={open}>
        {button && <IconGlobe />}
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
