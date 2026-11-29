// A link with an `href` that routes inside the app's hash router.
//
// The move runs as a React transition tagged with its direction, so the
// screens' <ViewTransition> (App.tsx) can slide the new screen in from the
// side it lies on: deeper into a pack comes from the right, back out from the
// left. A modified click (new window and the like) is left alone.

import { addTransitionType, startTransition, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router';

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  href: string;
  /** Takes the place of this screen in the history, as between a pack's tabs. */
  replace?: boolean;
  children?: ReactNode;
};

/** How deep a route sits: /packs < /packs/new < /packs/3f…/guide. Settings sits beside the packs. */
function depth(path: string): number {
  return path.split(/[?#]/)[0].split('/').filter(Boolean).length;
}

export function navDirection(from: string, to: string): 'nav-forward' | 'nav-back' {
  return depth(to) > depth(from) ? 'nav-forward' : 'nav-back';
}

export default function Link({ href, onClick, replace, ...rest }: Props) {
  const navigate = useNavigate();
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (rest.target && rest.target !== '_self') return;
    e.preventDefault();
    const type = navDirection(window.location.hash.slice(1) || '/', href);
    startTransition(() => {
      addTransitionType(type);
      void navigate(href, { replace });
    });
  };
  return <RouterLink to={href} replace={replace} onClick={go} {...rest} />;
}
