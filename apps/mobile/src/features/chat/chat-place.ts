import { createContext, useContext } from 'react';

/**
 * The chat a message is drawn in, and its PC: what a card inside it needs to act on the chat's PC (connecting a
 * connector there) and to be found again after leaving the app (a sign-in in the browser).
 */
export const ChatPlace = createContext<{ chatId: string; deviceId: string } | null>(null);

export const useChatPlace = () => useContext(ChatPlace);
