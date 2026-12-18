import { useLocalSearchParams } from 'expo-router';
import { NewChatScreen } from '@/features/chat/new-chat-screen';

export default function NewChatRoute() {
  const { deviceId, path, name, prompt } = useLocalSearchParams<{
    deviceId: string;
    path: string;
    name: string;
    prompt?: string;
  }>();
  return <NewChatScreen deviceId={deviceId} path={path} name={name} prompt={prompt} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
