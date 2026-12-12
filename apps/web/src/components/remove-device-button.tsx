'use client';

import { useMutation } from '@apollo/client/react';
import { Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { problemFrom } from '@/lib/errors';
import { REMOVE_DEVICE } from '@/lib/graphql';
import { Button } from './ui/button';

/** Removing a device also stops any stream playing on it. */
export function RemoveDeviceButton({ deviceId, name }: { deviceId: string; name: string }) {
  const router = useRouter();
  const [removeDevice, { loading }] = useMutation(REMOVE_DEVICE);
  const [error, setError] = useState<string | null>(null);

  async function onRemove() {
    if (!window.confirm(`Remove "${name}"? Anything playing on it will stop.`)) return;
    setError(null);
    try {
      await removeDevice({ variables: { deviceId } });
      router.refresh();
    } catch (cause) {
      setError(problemFrom(cause).message);
    }
  }

  return (
    <div className="flex items-center gap-3">
      {error && <span className="text-sm text-red-300">{error}</span>}
      <Button variant="danger" size="sm" onClick={onRemove} disabled={loading}>
        <Trash2 className="size-4" aria-hidden /> Remove
      </Button>
    </div>
  );
}
