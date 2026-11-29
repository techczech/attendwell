import { validBasePath } from '../../server/workshop-config.ts';
import type { QrDrawing } from './qr-code.ts';
import type { RuntimeSnapshot } from './runtime-types.ts';

export interface ParticipantShortcut {
  url: string;
  qr: QrDrawing;
}

const DNS_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
const LOCAL_HOST = /\.(?:localhost|local|internal|home\.arpa)$/;

/** The existing browser route for the listener that the current gateway actually serves. */
export function participantShortcutUrl(runtime: RuntimeSnapshot, workshopId: string): string | null {
  const { service, tunnel } = runtime;
  if (runtime.session !== 'running' || runtime.workshopId !== workshopId ||
      service.state !== 'running' || tunnel.state !== 'online' ||
      service.participantOrigin !== tunnel.url) return null;

  const base = URL.parse(tunnel.url);
  const organiser = URL.parse(service.organiserUrl);
  if (!base || !organiser || base.protocol !== 'https:' || base.hostname === organiser.hostname ||
      !DNS_HOST.test(base.hostname) || LOCAL_HOST.test(base.hostname)) return null;

  // Require the canonical base, with no user info, query, fragment or normalised-away path segments.
  if (tunnel.url !== base.href && tunnel.url + '/' !== base.href) return null;
  if (base.username || base.password || base.href !== base.origin + base.pathname) return null;

  if (base.pathname === '/') return base.origin + '/check-in';
  const prefix = base.pathname.replace(/\/$/, '');
  if (!validBasePath(prefix) || prefix === '/pair' || prefix === '/device') return null;
  // Prefixed browser links end in a slash so their relative assets and API requests stay under the prefix.
  return base.origin + prefix + '/';
}
