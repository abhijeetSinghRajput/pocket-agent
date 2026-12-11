import { Image } from 'expo-image';
import { Check, Eraser, Undo2, X } from 'lucide-react-native';
import { useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, Modal, NativeModules, TurboModuleRegistry, useWindowDimensions, View } from 'react-native';
import { GestureDetector, GestureHandlerRootView, usePanGesture } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Path, Svg } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import { sizeOf, type PickedFile } from '@/features/chat/upload';
import { Press, T, tap } from '@/ui/core';

/**
 * Drawing on a picture before it is sent: pen strokes in a few colours over the photo, undo and clear,
 * then the photo and the drawing are saved as one new JPEG that takes the picked one's place.
 * Needs the view-shot native module (app 2.8.0 and later); without it the option isn't offered.
 */
export const canMarkUp = (() => {
  try {
    return !!(TurboModuleRegistry.get('RNViewShot') ?? NativeModules.RNViewShot);
  } catch {
    return false;
  }
})();

const COLORS = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff', '#111111'];
const WIDTHS = [4, 9];
const WHITE = '#ffffff';

type Stroke = { color: string; width: number; d: string };

/** Points as a smooth SVG path (quadratic curves through the midpoints). */
function pathOf(points: number[]): string {
  if (points.length < 2) return '';
  if (points.length === 2) return `M${points[0]} ${points[1]} l0.1 0.1`;
  let d = `M${points[0]} ${points[1]}`;
  for (let i = 2; i < points.length - 2; i += 2) {
    const mx = (points[i]! + points[i + 2]!) / 2;
    const my = (points[i + 1]! + points[i + 3]!) / 2;
    d += ` Q${points[i]} ${points[i + 1]} ${mx} ${my}`;
  }
  d += ` L${points[points.length - 2]} ${points[points.length - 1]}`;
  return d;
}

export function PhotoMarkup({
  uri,
  name,
  open,
  onClose,
  onDone,
}: {
  uri: string;
  name: string;
  open: boolean;
  onClose: () => void;
  /** The drawn-on picture, as a new file. */
  onDone: (file: PickedFile) => void;
}) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [live, setLive] = useState<number[]>([]);
  const [color, setColor] = useState(COLORS[0]!);
  const [penWidth, setPenWidth] = useState(WIDTHS[0]!);
  const [saving, setSaving] = useState(false);
  const canvas = useRef<ComponentRef<typeof View>>(null);

  // The photo fitted between the top bar and the tools, keeping its shape: that area is what is saved.
  const top = insets.top + 60;
  const bottom = insets.bottom + 120;
  const roomW = width - 16;
  const roomH = height - top - bottom;
  const ratio = natural ? natural.w / natural.h : 3 / 4;
  const box = roomW / roomH > ratio ? { w: roomH * ratio, h: roomH } : { w: roomW, h: roomW / ratio };

  const addPoint = (x: number, y: number) => setLive((p) => [...p, Math.round(x), Math.round(y)]);
  const finish = () =>
    setLive((p) => {
      if (p.length >= 2) setStrokes((s) => [...s, { color, width: penWidth, d: pathOf(p) }]);
      return [];
    });
  const draw = usePanGesture({
    minDistance: 0,
    onBegin: (e) => {
      'worklet';
      scheduleOnRN(addPoint, e.x, e.y);
    },
    onUpdate: (e) => {
      'worklet';
      scheduleOnRN(addPoint, e.x, e.y);
    },
    onFinalize: () => {
      'worklet';
      scheduleOnRN(finish);
    },
  });

  const reset = () => {
    setStrokes([]);
    setLive([]);
    setSaving(false);
  };
  const cancel = () => {
    reset();
    onClose();
  };
  const save = async () => {
    if (!strokes.length) return cancel();
    setSaving(true);
    try {
      const { captureRef } = await import('react-native-view-shot');
      // Saved at the photo's own size (capped), not the screen's: drawing doesn't cost sharpness.
      const scale = natural ? Math.min(1, 2048 / Math.max(natural.w, natural.h)) : 1;
      const out = await captureRef(canvas, {
        format: 'jpg',
        quality: 0.9,
        result: 'tmpfile',
        ...(natural ? { width: Math.round(natural.w * scale), height: Math.round(natural.h * scale) } : {}),
      });
      const base = name.replace(/\.[^.]+$/, '') || 'photo';
      onDone({ uri: out, name: `${base}-drawn.jpg`, mime: 'image/jpeg', size: sizeOf(out) });
      reset();
    } catch {
      setSaving(false);
    }
  };

  if (!open) return null;
  return (
    <Modal transparent visible statusBarTranslucent navigationBarTranslucent animationType="fade" onRequestClose={cancel}>
      <GestureHandlerRootView style={{ flex: 1, backgroundColor: '#000000' }}>
        <View
          style={{
            position: 'absolute',
            top: insets.top + 8,
            left: 8,
            right: 8,
            height: 44,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <Press accessibilityRole="button" accessibilityLabel="Cancel" onPress={cancel} hitSlop={6} style={iconButton}>
            <X size={22} color={WHITE} />
          </Press>
          <T variant="smallMedium" style={{ color: WHITE, flex: 1 }} numberOfLines={1}>
            Draw on the photo
          </T>
          <Press
            accessibilityRole="button"
            accessibilityLabel="Undo"
            disabled={!strokes.length}
            onPress={() => setStrokes((s) => s.slice(0, -1))}
            hitSlop={6}
            style={[iconButton, { opacity: strokes.length ? 1 : 0.4 }]}
          >
            <Undo2 size={21} color={WHITE} />
          </Press>
          <Press
            accessibilityRole="button"
            accessibilityLabel="Clear"
            disabled={!strokes.length}
            onPress={() => setStrokes([])}
            hitSlop={6}
            style={[iconButton, { opacity: strokes.length ? 1 : 0.4 }]}
          >
            <Eraser size={21} color={WHITE} />
          </Press>
          <Press
            accessibilityRole="button"
            accessibilityLabel="Done"
            onPress={() => void save()}
            disabled={saving}
            testID="markup-done"
            style={[iconButton, { backgroundColor: '#f67f2f' }]}
          >
            {saving ? <ActivityIndicator size="small" color="#000000" /> : <Check size={21} color="#000000" />}
          </Press>
        </View>

        <View style={{ position: 'absolute', top, left: 8, right: 8, height: roomH, alignItems: 'center', justifyContent: 'center' }}>
          <GestureDetector gesture={draw}>
            <View ref={canvas} collapsable={false} style={{ width: box.w, height: box.h, backgroundColor: '#000000' }}>
              <Image
                source={{ uri }}
                style={{ width: box.w, height: box.h }}
                contentFit="contain"
                onLoad={(e) => setNatural({ w: e.source.width, h: e.source.height })}
                accessibilityLabel={name}
                accessibilityIgnoresInvertColors
              />
              <Svg width={box.w} height={box.h} style={{ position: 'absolute', left: 0, top: 0 }}>
                {strokes.map((s, i) => (
                  <Path key={i} d={s.d} stroke={s.color} strokeWidth={s.width} strokeLinecap="round" strokeLinejoin="round" fill="none" />
                ))}
                {live.length >= 2 && (
                  <Path d={pathOf(live)} stroke={color} strokeWidth={penWidth} strokeLinecap="round" strokeLinejoin="round" fill="none" />
                )}
              </Svg>
            </View>
          </GestureDetector>
        </View>

        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: insets.bottom + 20,
            alignItems: 'center',
            gap: 14,
          }}
        >
          <View style={{ flexDirection: 'row', gap: 12 }}>
            {COLORS.map((c) => (
              <Press
                key={c}
                accessibilityRole="button"
                accessibilityLabel={`Colour ${c}`}
                accessibilityState={{ selected: c === color }}
                onPress={() => {
                  tap();
                  setColor(c);
                }}
                scale={0.9}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  backgroundColor: c,
                  borderWidth: c === color ? 3 : 1.5,
                  borderColor: c === color ? WHITE : 'rgba(255,255,255,0.35)',
                }}
              />
            ))}
          </View>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            {WIDTHS.map((w) => (
              <Press
                key={w}
                accessibilityRole="button"
                accessibilityLabel={w === WIDTHS[0] ? 'Thin pen' : 'Thick pen'}
                accessibilityState={{ selected: w === penWidth }}
                onPress={() => setPenWidth(w)}
                style={{
                  width: 44,
                  height: 32,
                  borderRadius: 16,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: w === penWidth ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.08)',
                }}
              >
                <View style={{ width: 20, height: w, borderRadius: w / 2, backgroundColor: color }} />
              </Press>
            ))}
          </View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const iconButton = {
  width: 40,
  height: 40,
  borderRadius: 20,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
};
