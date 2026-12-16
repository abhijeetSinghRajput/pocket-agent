import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';

const OverlayContext = createContext<((node: ReactNode | null) => void) | null>(null);

/**
 * Draws one overlay over the whole app, in the app's own window. A React Native Modal is a window of
 * its own on Android: opened while a finger is still down (a long-press menu), that touch could stay
 * with the screen below and the Modal took no taps at all until the back button. An overlay here
 * shares the window with the screen, so it opens mid-press and takes the next tap like anything else.
 */
export function OverlayProvider({ children }: { children: ReactNode }) {
  const [node, setNode] = useState<ReactNode | null>(null);
  return (
    <OverlayContext.Provider value={setNode}>
      <View style={{ flex: 1 }}>
        {children}
        {node ? (
          // Above the screens (which may carry elevation of their own), under the toasts.
          <View style={[StyleSheet.absoluteFill, { zIndex: 50, elevation: 50 }]} pointerEvents="box-none">
            {node}
          </View>
        ) : null}
      </View>
    </OverlayContext.Provider>
  );
}

/**
 * While mounted, shows `children` over the app (positioned in window coordinates, as
 * `measureInWindow` gives them). The back button calls `onBack`.
 */
export function Overlay({ children, onBack }: { children: ReactNode; onBack: () => void }) {
  const show = useContext(OverlayContext);
  if (!show) throw new Error('Overlay needs an OverlayProvider above it');
  useEffect(() => {
    show(children);
  }, [show, children]);
  useEffect(() => () => show(null), [show]);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onBack();
      return true;
    });
    return () => sub.remove();
  }, [onBack]);
  return null;
}
