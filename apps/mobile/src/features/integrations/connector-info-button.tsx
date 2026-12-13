import { useRouter } from 'expo-router';
import { Info } from 'lucide-react-native';
import { useConnectorDetailFor } from '@/lib/connector-directory';
import { IconButton } from '@/ui/core';

/**
 * The ⓘ in a connector's screens (its accounts, its tools): opens its detail page, as Browse lists it. Shown only
 * when Browse has one (a custom server has none); a filled circle, so it is easy to hit.
 */
export function ConnectorInfoButton({
  deviceId,
  integration,
}: {
  deviceId: string;
  integration: { template?: string | null; url?: string | null } | null | undefined;
}) {
  const router = useRouter();
  const detail = useConnectorDetailFor(deviceId, {
    template: integration?.template ?? null,
    url: integration?.url ?? null,
  });
  const entry = detail.data?.entry;
  if (!entry) return null;
  return (
    <IconButton
      icon={Info}
      label={`About ${entry.title}`}
      tone="default"
      filled
      size={40}
      testID="connector-info"
      onPress={() =>
        router.push({
          pathname: '/devices/[id]/integrations/connector/[entry]',
          params: { id: deviceId, entry: entry.id },
        })
      }
    />
  );
}
