import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { View } from 'react-native';
import { offerReturnUrl, RETURN_URL } from '@/lib/oauth-session';
import { useTheme } from '@/lib/theme';
import { useToast } from '@/ui/toast';

/**
 * Where a sign-in's consent page returns to (Milestone 8.5). The browser session normally takes the link itself;
 * some Android browsers hand it to the app instead, and then it lands here. It is passed to the sign-in waiting in
 * this app run (which finishes it), and this screen goes away. Nothing waiting (the app was closed meanwhile): the
 * secret that could finish it is gone with it, so the owner starts again.
 */
export default function OAuthReturnRoute() {
  const { c } = useTheme();
  const router = useRouter();
  const toast = useToast();
  const { handle } = useLocalSearchParams<{ handle?: string }>();

  useEffect(() => {
    const r = offerReturnUrl(`${RETURN_URL}?${new URLSearchParams({ handle: handle ?? '' }).toString()}`);
    if (r === 'stale') {
      toast({
        title: 'This sign-in can’t be finished anymore. Start it again from the app.',
        tone: 'warning',
        key: 'integration-signin',
      });
    }
    if (router.canGoBack()) router.back();
    else router.replace('/integrations');
    // Once, for the link that opened this screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <View style={{ flex: 1, backgroundColor: c.background }} />;
}
