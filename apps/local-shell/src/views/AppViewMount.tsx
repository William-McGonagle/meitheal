import type { ContributionEntry } from '@meitheal/guest';
import type { RemoteUiTransport } from '../remote-ui';
import { GuestFrame } from './GuestFrame';
import { RemoteViewPage } from './RemoteViewPage';

export interface AppViewMountProps {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly transport: RemoteUiTransport;
  readonly csrfToken: string;
  readonly params?: Record<string, unknown>;
  readonly route?: string;
  readonly uiMode?: 'protocol' | 'react-guest';
  readonly guestUrl?: string;
  readonly contributions?: Record<string, readonly ContributionEntry[]>;
  readonly onHostNavigate?: (route: string) => void;
  readonly chrome?: 'host' | 'app';
}

/** Picks protocol RemoteViewPage vs React GuestFrame (ADR-0012). */
export function AppViewMount(props: AppViewMountProps) {
  const chrome = props.chrome ?? 'host';
  if (props.uiMode === 'react-guest' && props.guestUrl) {
    return (
      <GuestFrame
        appId={props.appId}
        viewId={props.viewId}
        title={props.title}
        guestUrl={props.guestUrl}
        csrfToken={props.csrfToken}
        chrome={chrome}
        {...(props.params !== undefined ? { params: props.params } : {})}
        {...(props.route !== undefined ? { route: props.route } : {})}
        {...(props.contributions !== undefined ? { contributions: props.contributions } : {})}
        {...(props.onHostNavigate !== undefined ? { onHostNavigate: props.onHostNavigate } : {})}
      />
    );
  }
  return (
    <RemoteViewPage
      appId={props.appId}
      viewId={props.viewId}
      title={props.title}
      transport={props.transport}
      chrome={chrome}
      {...(props.params !== undefined ? { params: props.params } : {})}
      {...(props.route !== undefined ? { route: props.route } : {})}
      {...(props.onHostNavigate !== undefined ? { onHostNavigate: props.onHostNavigate } : {})}
    />
  );
}
