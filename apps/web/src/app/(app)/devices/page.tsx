import { Monitor, Smartphone, Tv } from 'lucide-react';
import type { Metadata } from 'next';
import { RemoveDeviceButton } from '@/components/remove-device-button';
import { Badge } from '@/components/ui/badge';
import { fetchPage } from '@/lib/apollo/server';
import { currentDeviceId } from '@/lib/device-server';
import { DEVICES_PAGE, type DeviceType } from '@/lib/graphql';
import { getSessionInfo } from '@/lib/session';

export const metadata: Metadata = { title: 'Devices' };

const ICONS: Record<DeviceType, typeof Monitor> = {
  WEB: Monitor,
  MOBILE: Smartphone,
  SMART_TV: Tv,
  STB: Tv,
};

const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

export default async function DevicesPage() {
  const [{ me, myDevices }, session] = await Promise.all([
    fetchPage(DEVICES_PAGE, {}),
    getSessionInfo(),
  ]);
  const thisDevice = session ? await currentDeviceId(session.userId) : null;

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Your devices</h1>
        <p className="mt-1 text-zinc-400">
          Your <span className="text-zinc-200">{me.plan}</span> plan streams on {me.maxStreams}{' '}
          screen{me.maxStreams === 1 ? '' : 's'} at a time, from up to {me.maxDevices} devices. This
          browser registers itself the first time you press play.
        </p>
      </div>
      <p className="text-sm text-zinc-400">
        {myDevices.length} of {me.maxDevices} devices used
      </p>
      {myDevices.length === 0 ? (
        <p className="text-zinc-400">No devices yet.</p>
      ) : (
        <ul className="divide-y divide-zinc-800 rounded-lg ring-1 ring-zinc-800">
          {myDevices.map((device) => {
            const Icon = ICONS[device.type];
            return (
              <li key={device.id} className="flex items-center gap-4 p-4">
                <Icon className="size-6 text-zinc-400" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 font-medium">
                    {device.name}
                    {device.id === thisDevice && <Badge variant="brand">This browser</Badge>}
                  </p>
                  <p className="text-sm text-zinc-400">
                    Last used {dateFormat.format(new Date(device.lastSeen))}
                  </p>
                </div>
                <RemoveDeviceButton deviceId={device.id} name={device.name} />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
