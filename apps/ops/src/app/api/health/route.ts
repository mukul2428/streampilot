/**
 * Liveness for the load balancer: the server answers. No session and no downstream
 * calls, so a BFF outage does not make the load balancer drop the app too.
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ status: 'ok' });
}
