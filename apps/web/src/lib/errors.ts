import { CombinedGraphQLErrors, ServerError } from '@apollo/client';

/**
 * Turn an error from the BFF into something a viewer can act on. The BFF puts a
 * stable `extensions.code` (and sometimes `extensions.details`) on every error,
 * so the UI branches on codes, never on message text.
 */
export interface Problem {
  code: string;
  title: string;
  message: string;
  action?: { label: string; href: string };
}

export interface ActiveStream {
  titleId: string;
  deviceId: string;
  deviceName?: string;
  startedAt: string;
}

interface ErrorInfo {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

/** The code, message and details of the first GraphQL error, whatever the error's form. */
export function errorInfo(error: unknown): ErrorInfo {
  if (CombinedGraphQLErrors.is(error)) {
    const first = error.errors[0];
    const code = first?.extensions?.code;
    const details = first?.extensions?.details;
    return {
      code: typeof code === 'string' ? code : 'INTERNAL',
      message: first?.message ?? error.message,
      details:
        typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : {},
    };
  }
  if (ServerError.is(error) && error.statusCode === 401) {
    return { code: 'UNAUTHENTICATED', message: error.message, details: {} };
  }
  return {
    code: 'NETWORK',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  };
}

function activeStreams(details: Record<string, unknown>): ActiveStream[] {
  const streams = details.activeStreams;
  return Array.isArray(streams) ? (streams as ActiveStream[]) : [];
}

export function describeProblem({ code, message, details }: ErrorInfo): Problem {
  switch (code) {
    case 'UNAUTHENTICATED':
      return {
        code,
        title: 'Please sign in again',
        message: 'Your session has ended.',
        action: { label: 'Sign in', href: '/signin' },
      };
    case 'NOT_ENTITLED':
      return {
        code,
        title: 'Not included in your plan',
        message: `Your ${typeof details.plan === 'string' ? details.plan : 'current'} plan does not include this title.`,
        action: { label: 'Browse what you can watch', href: '/' },
      };
    case 'CONCURRENCY_LIMIT_REACHED': {
      const devices = activeStreams(details).map((stream) => stream.deviceName ?? stream.deviceId);
      const max = typeof details.maxStreams === 'number' ? details.maxStreams : undefined;
      return {
        code,
        title: 'Too many streams',
        message:
          `${message}.` +
          (devices.length > 0 ? ` Watching now on: ${devices.join(', ')}.` : '') +
          (max !== undefined ? ` Stop one of them, or wait a minute after it stops.` : ''),
        action: { label: 'Manage devices', href: '/devices' },
      };
    }
    case 'DEVICE_LIMIT_REACHED':
      return {
        code,
        title: 'Device limit reached',
        message: 'You can register up to 5 devices. Remove one to watch on this browser.',
        action: { label: 'Manage devices', href: '/devices' },
      };
    case 'DEVICE_NOT_REGISTERED':
    case 'DEVICE_REGISTERED_TO_ANOTHER_USER':
      return {
        code,
        title: 'This device cannot play',
        message: message,
        action: { label: 'Manage devices', href: '/devices' },
      };
    case 'SESSION_EXPIRED':
      return {
        code,
        title: 'Playback stopped',
        message:
          'This stream timed out or was removed, for example from the devices page. Start it again to continue.',
      };
    case 'NOT_PLAYABLE':
      return { code, title: 'Pick an episode', message };
    case 'TITLE_NOT_FOUND':
      return { code, title: 'Title not found', message, action: { label: 'Go home', href: '/' } };
    case 'NETWORK':
    case 'DEPENDENCY_UNAVAILABLE':
    case 'BAD_GATEWAY':
      return {
        code,
        title: 'Service unavailable',
        message: 'We could not reach the service. Please try again in a moment.',
      };
    default:
      return { code, title: 'Something went wrong', message };
  }
}

export function problemFrom(error: unknown): Problem {
  return describeProblem(errorInfo(error));
}
