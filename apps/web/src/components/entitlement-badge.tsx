import { Lock } from 'lucide-react';
import type { Entitlement } from '@/lib/graphql';
import { Badge } from './ui/badge';

/** What the viewer's plan allows for a title; the BFF resolves it per user. */
export function EntitlementBadge({ entitlement }: { entitlement: Entitlement }) {
  switch (entitlement.reason) {
    case 'SUBSCRIPTION':
      return <Badge variant="success">Included in your plan</Badge>;
    case 'GRANT':
      return <Badge variant="brand">Free to watch</Badge>;
    case 'UNAVAILABLE':
      return (
        <Badge variant="locked">
          <Lock className="size-3" aria-hidden /> Can't check your plan right now
        </Badge>
      );
    default:
      return (
        <Badge variant="locked">
          <Lock className="size-3" aria-hidden /> Upgrade to watch
        </Badge>
      );
  }
}
