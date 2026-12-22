import {
  agentName,
  agentProduct,
  buildChat,
  commandError,
  NEW_CHAT_MODE,
  modesFor,
  signInCommand,
  newChatModel,
  waitForSession,
} from '@pocket-agent/core';
import {
  attachmentLimit,
  CommandResponse,
  providerAgentVersion,
  CODEX_MODES_AGENT_VERSION,
  RESUME_FILES_AGENT_VERSION,
  versionBelow,
  type CommandDto,
  type ProviderId,
  type TurnEffort,
  type TurnMode,
} from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ArrowLeft, ChevronDown, Folder, Monitor } from 'lucide-react-native';
import { useEffect, useEffectEvent, useMemo, useRef, useState, type ComponentRef } from 'react';
import { findNodeHandle, Keyboard, Pressable, ScrollView, TextInput, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import Animated, {
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AgentPicker } from '@/features/chat/agent-picker';
import { AttachButton, MicButton, SendButton } from '@/features/chat/composer';
import { canDictate, useDictation } from '@/features/chat/dictation';
import { DraftFiles } from '@/features/chat/draft-files';
import { ChatMessages } from '@/features/chat/messages';
import { AttachMenu, ModelPicker, ModePicker } from '@/features/chat/pickers';
import { newId } from '@/features/chat/upload';
import { useDraftFiles } from '@/features/chat/use-draft-files';
import { NewChatSheet, type Place } from '@/features/sessions/new-chat-sheet';
import { enableImagePaste, ensureImagePaste, type PastedImage } from '../../../modules/image-paste';
import { apiRequest } from '@/lib/api';
import { getDraft, newChatDraftKey, saveDraft, useDraft } from '@/lib/drafts';
import { useDevices } from '@/lib/data';
import { dur, ease, enter, exit, layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { buzz, IconButton, Press, T, thud } from '@/ui/core';
import { Notice, Roll } from '@/ui/feedback';
import { Pip } from '@/ui/pip';

const fetchCommand = (id: string) => apiRequest(`/commands/${id}`, CommandResponse).then((r) => r.command);

/**
 * A chat that has not started yet, in a folder picked from New chat. Sending the first message
 * starts the chosen agent (Claude Code, or Codex when the PC has it) there on the PC; the chat
 * then opens as the real session.
 */
export function NewChatScreen({
  deviceId,
  path,
  name,
  prompt,
}: {
  deviceId: string;
  path: string;
  name: string;
  /** Text to start with when nothing is typed yet (Workflows → Describe a workflow). */
  prompt?: string | undefined;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const device = useDevices().state.data?.find((d) => d.id === deviceId);
  // What is typed stays on this phone until sent (per PC and folder): leaving and coming back,
  // or closing the app, keeps it, like an open chat's draft.
  const draftKey = newChatDraftKey(deviceId, path);
  const { ready: draftReady } = useDraft(draftKey);
  // Which agent: Claude Code, or another the PC reports (Codex, Antigravity) that its PC agent
  // can start. A draft keeps the agent it was typed for (shown on its row in the chat list).
  const [provider, setProvider] = useState<ProviderId>(() => getDraft(draftKey).provider ?? 'claude-code');
  const [text, setTyped] = useState(() => getDraft(draftKey).text || prompt || '');
  const setText = (next: string) => {
    setTyped(next);
    saveDraft(draftKey, { ...getDraft(draftKey), text: next });
  };
  // Drafts are read from storage once: one that wasn't read yet comes back when it is.
  const [restored, setRestored] = useState(false);
  if (draftReady && !restored) {
    setRestored(true);
    const saved = getDraft(draftKey);
    if (saved.text && !text) setTyped(saved.text);
    if (saved.provider) setProvider(saved.provider);
  }
  const dictation = useDictation(text, setText);
  const [dictates] = useState(canDictate);
  // null until picked: the new-chat default (Opus) applies; '' is the PC's own default.
  const [model, setModel] = useState<string | null>(null);
  const [mode, setMode] = useState<string>(NEW_CHAT_MODE);
  const [effort, setEffort] = useState('');
  const others = (device?.agents ?? []).filter(
    (a) => !versionBelow(device?.agentVersion ?? '0', providerAgentVersion(a.provider)),
  );
  const other = others.find((a) => a.provider === provider);
  const agent: ProviderId = other ? other.provider : 'claude-code';
  const isCodex = agent === 'codex';
  // Codex takes a mode on PCs from 2.7.0; Antigravity always (its PC agent is newer).
  const modesOk = !isCodex || !versionBelow(device?.agentVersion ?? '0', CODEX_MODES_AGENT_VERSION);
  const signIn = signInCommand(agent);
  // The first message once sent: shown as sent while the PC starts Claude.
  const [command, setCommand] = useState<CommandDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dock, setDock] = useState(0);
  const key = useRef(newId());
  const alive = useRef(true);
  const box = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const models = (other ? other.models : device?.models) ?? [];
  // A model the PC no longer offers is never sent. Another agent starts on its own default.
  const chosenModel =
    model !== null && (model === '' || models.some((m) => m.id === model))
      ? model
      : other
        ? ''
        : newChatModel(models);
  const starting = command !== null;
  // Sent while files still upload: it starts once they are stored.
  const [uploadWait, setUploadWait] = useState(false);
  const locked = !device
    ? 'This PC is no longer paired.'
    : device.status !== 'Online'
      ? 'Your PC is offline. Start Pocket Agent on it to begin.'
      : other && !other.signedIn
        ? `Sign in to ${agentProduct(agent)} on your PC first (run \`${signIn}\` there).`
        : null;
  // The folder can still be changed before the first message: the same New chat drawer opens,
  // and what is typed (and attached) comes along to the folder picked.
  const [picking, setPicking] = useState(false);
  function changeFolder(place: Place) {
    if (place.deviceId === deviceId && place.path === path) return;
    const to = newChatDraftKey(place.deviceId, place.path);
    const there = getDraft(to);
    const keep = text.trim() ? text : there.text;
    saveDraft(to, { ...there, text: keep, provider });
    saveDraft(draftKey, { text: '', files: [] });
    if (keep !== text) setTyped(keep);
    if (place.deviceId !== deviceId) {
      // Another PC has its own agents and models.
      setModel(null);
      setEffort('');
    }
    setError(null);
    router.setParams({ deviceId: place.deviceId, path: place.path, name: place.name });
  }
  const items = useMemo(() => (command ? buildChat([], [command]) : []), [command]);

  // Photos and files go with the first message (PC agents from 0.1.6 take them).
  const [attachOpen, setAttachOpen] = useState(false);
  const files = useDraftFiles(attachmentLimit(device?.agentVersion), setError);
  const canAttach =
    !locked && !starting && !versionBelow(device?.agentVersion ?? '0', RESUME_FILES_AGENT_VERSION);
  const onPasted = useEffectEvent((pasted: PastedImage[]) => files.add(pasted));
  useEffect(() => {
    const tag = canAttach && box.current ? findNodeHandle(box.current) : null;
    if (tag == null) return;
    return enableImagePaste(tag, onPasted);
  }, [canAttach]);
  const hasContent = !!text.trim() || files.ready.length > 0 || files.uploading;

  async function start() {
    dictation.cancel();
    // A first message can be just files: Claude is then told what they are called.
    const attached = files.drafts.filter((d) => d.status === 'ready' || d.status === 'uploading');
    const value =
      text.trim() ||
      (attached.length ? `Attached: ${attached.map((d) => d.ref?.name ?? d.file.name).join(', ')}` : '');
    if (!value || starting || uploadWait || locked) return;
    // Sent: the keyboard goes away, so the conversation has the screen (like a messenger).
    Keyboard.dismiss();
    const typed = text;
    setError(null);
    thud();
    try {
      // Files still uploading: the session starts once they are stored (they show their progress).
      let ids = files.ids;
      if (files.uploading) {
        setUploadWait(true);
        try {
          ids = (await files.settled()).map((f) => f.id);
        } finally {
          setUploadWait(false);
        }
        if (!alive.current) return;
      }
      let { command: sent } = await apiRequest(`/devices/${deviceId}/sessions`, CommandResponse, {
        method: 'POST',
        body: {
          ...(other ? { provider: agent } : {}),
          projectPath: path,
          text: value,
          idempotencyKey: key.current,
          ...(chosenModel ? { model: chosenModel } : {}),
          ...(mode && modesOk ? { permissionMode: mode as TurnMode } : {}),
          ...(effort ? { effort: effort as TurnEffort } : {}),
          ...(ids.length ? { attachmentIds: ids } : {}),
        },
      });
      setCommand(sent);
      setText('');
      // The files now belong to the message (shown in it while the PC starts Claude).
      files.clear();
      sent = await waitForSession(sent, fetchCommand, () => alive.current);
      if (!alive.current) return;
      if (sent.sessionId) {
        buzz(true);
        router.replace({ pathname: '/chat/[id]', params: { id: sent.sessionId } });
        return;
      }
      buzz(false);
      setError(commandError(sent) ?? 'Your PC did not start the session in time.');
      setText(typed);
      setCommand(null);
      key.current = newId();
    } catch (err) {
      if (!alive.current) return;
      buzz(false);
      setError((err as Error).message);
      setText(typed);
      setCommand(null);
    }
  }

  const focus = useSharedValue(0);
  const edge = useAnimatedStyle(() => ({
    borderColor: interpolateColor(focus.value, [0, 1], [c.border, alpha(c.primary, 0.6)]),
  }));

  return (
    <View style={{ flex: 1, backgroundColor: c.background }} accessibilityLabel={`New chat in ${name}`}>
      <View
        testID="chat-header"
        style={{
          paddingTop: insets.top + 4,
          paddingBottom: 8,
          paddingHorizontal: 6,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          backgroundColor: c.bar,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
        }}
      >
        <IconButton
          icon={ArrowLeft}
          label="Back"
          tone="default"
          disabled={starting}
          onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        />
        <Press
          accessibilityRole="button"
          accessibilityLabel={`Folder ${name}. Change folder`}
          disabled={starting}
          dim={false}
          scale={0.98}
          onPress={() => setPicking(true)}
          testID="change-folder"
          style={{ flex: 1, minWidth: 0, marginLeft: 4, paddingVertical: 2 }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <T variant="subheading" numberOfLines={1} accessibilityRole="header" style={{ flexShrink: 1 }}>
              {name}
            </T>
            {!starting && <ChevronDown size={16} color={c.mutedForeground} strokeWidth={2.2} />}
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 }}>
            <View style={{ flexShrink: 1 }}>
              <Roll
                text={starting ? 'starting…' : 'new chat'}
                variant={starting ? 'captionMedium' : 'caption'}
                color={starting ? c.primary : c.mutedForeground}
              />
            </View>
            {device && (
              <>
                <T variant="caption" tone="muted" accessibilityElementsHidden>
                  ·
                </T>
                <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {device.name}
                </T>
              </>
            )}
          </View>
        </Press>
      </View>

      <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={-insets.bottom} style={{ flex: 1 }}>
        <View style={{ flex: 1 }}>
          {starting ? (
            <ChatMessages items={items} typing="starting" bottomInset={dock} />
          ) : (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ flexGrow: 1, paddingBottom: dock }}
            >
              {others.length > 0 && (
                <View style={{ paddingHorizontal: 12, paddingTop: 12 }}>
                  <AgentPicker
                    agents={['claude-code', ...others.map((a) => a.provider)]}
                    value={agent}
                    onChange={(next) => {
                      setProvider(next);
                      saveDraft(draftKey, { ...getDraft(draftKey), provider: next });
                      // Each agent has its own models.
                      setModel(null);
                      setEffort('');
                    }}
                  />
                </View>
              )}
              <Animated.View
                entering={enter.rise(others.length + 1)}
                style={{
                  flex: 1,
                  justifyContent: 'center',
                  paddingHorizontal: 20,
                  paddingVertical: 24,
                  gap: 10,
                }}
              >
                {/* Pip naps while the PC is offline, watches the message box while you type. */}
                <View style={{ marginLeft: -14, marginBottom: -6 }}>
                  <Pip
                    size={88}
                    state={device && device.status !== 'Online' ? 'sleep' : 'idle'}
                    face={locked ? 'confused' : text.trim() ? 'attentive' : 'neutral'}
                    gaze={text.trim() && !locked ? { nx: 0, ny: 0.9 } : null}
                  />
                </View>
                <View accessibilityRole="header">
                  <Roll text={`What should ${agentName(agent)} do?`} variant="title" />
                </View>
                <View style={{ gap: 6, marginTop: 2 }}>
                  <Press
                    accessibilityRole="button"
                    accessibilityLabel={`Folder ${path}. Change folder`}
                    onPress={() => setPicking(true)}
                    scale={0.985}
                    testID="change-folder-path"
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 2 }}
                  >
                    <Folder size={16} color={c.mutedForeground} />
                    <T
                      variant="caption"
                      numberOfLines={1}
                      ellipsizeMode="head"
                      style={{ flex: 1, fontFamily: fonts.mono }}
                    >
                      {path}
                    </T>
                    <T variant="captionMedium" tone="primary">
                      Change
                    </T>
                  </Press>
                  {device && (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <Monitor size={16} color={c.mutedForeground} />
                      <T variant="caption" numberOfLines={1} style={{ flex: 1 }}>
                        {device.name}
                      </T>
                    </View>
                  )}
                </View>
                <T variant="small" tone="muted" style={{ marginTop: 4 }}>
                  {agentProduct(agent)} starts when you send your first message.{' '}
                  {agent === 'claude-code'
                    ? 'Anything that needs permission asks you here.'
                    : agent !== 'codex'
                      ? device?.remoteApprovalEnabled
                        ? 'It keeps its own permission settings; anything it asks before doing comes to you here.'
                        : 'It keeps its own permission settings; anything it asks before doing is declined, because remote approval is off on this PC.'
                      : device?.remoteApprovalEnabled
                        ? 'It works in its sandbox: it changes files in this folder and asks you here for anything more.'
                        : 'It works in its sandbox: it changes files in this folder. Anything more is declined, because remote approval is off on this PC.'}
                </T>
              </Animated.View>
            </ScrollView>
          )}

          <View
            pointerEvents="box-none"
            onLayout={(e) => setDock(Math.round(e.nativeEvent.layout.height))}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              paddingHorizontal: 12,
              paddingTop: 4,
              paddingBottom: 12 + insets.bottom,
              gap: 8,
            }}
          >
            {(error ?? dictation.error) && (
              <Animated.View exiting={exit.fade} layout={layout} testID="send-error">
                <Notice solid>{error ?? dictation.error}</Notice>
              </Animated.View>
            )}
            <Animated.View
              layout={layout}
              testID="composer"
              style={[
                { borderRadius: radius.xl, borderWidth: 1.5, backgroundColor: c.card, overflow: 'hidden' },
                edge,
              ]}
            >
              <Pressable
                accessibilityLabel="First message"
                onPress={() => box.current?.focus()}
                disabled={!!locked || starting}
                style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
              />
              <DraftFiles drafts={files.drafts} onRemove={files.remove} onReplace={files.replace} />
              <TextInput
                ref={box}
                value={text}
                onChangeText={setText}
                multiline
                maxLength={20_000}
                editable={!locked && !starting}
                accessibilityLabel="First message"
                testID="ns-text"
                placeholder={locked ?? (starting ? 'Starting on your PC…' : `Message ${agentName(agent)}…`)}
                placeholderTextColor={c.mutedForeground}
                selectionColor={c.primary}
                onFocus={() => {
                  focus.set(withTiming(1, { duration: dur.quick, easing: ease.out }));
                  if (canAttach) ensureImagePaste(findNodeHandle(box.current));
                }}
                onBlur={() => focus.set(withTiming(0, { duration: dur.quick, easing: ease.out }))}
                style={{
                  fontFamily: fonts.regular,
                  fontSize: 16,
                  lineHeight: 22,
                  color: c.foreground,
                  paddingHorizontal: 16,
                  paddingTop: 12,
                  paddingBottom: 4,
                  maxHeight: 160,
                  textAlignVertical: 'top',
                }}
              />
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingHorizontal: 8,
                  paddingTop: 4,
                  paddingBottom: 8,
                }}
              >
                {canAttach && <AttachButton disabled={files.room <= 0} onPress={() => setAttachOpen(true)} />}
                {!locked && (
                  <>
                    {modesOk && (
                      <ModePicker value={mode} onChange={setMode} locked={null} modes={modesFor(agent)} />
                    )}
                    <ModelPicker
                      models={models}
                      value={chosenModel}
                      onChange={setModel}
                      effort={effort}
                      onEffort={setEffort}
                      locked={null}
                    />
                  </>
                )}
                <View style={{ flex: 1 }} />
                {dictates && !locked && <MicButton dictation={dictation} disabled={starting} />}
                <SendButton
                  stopMode={false}
                  disabled={starting || uploadWait || !hasContent || !!locked}
                  busy={starting || uploadWait}
                  label={
                    uploadWait ? 'Uploading files…' : starting ? 'Starting on your PC…' : 'Start session'
                  }
                  onPress={() => void start()}
                />
              </View>
            </Animated.View>
          </View>
        </View>
      </KeyboardAvoidingView>
      <NewChatSheet
        open={picking}
        onClose={() => setPicking(false)}
        onPick={changeFolder}
        at={{ deviceId, path, name }}
      />
      <AttachMenu
        open={attachOpen}
        onClose={() => setAttachOpen(false)}
        onPick={files.add}
        room={files.room}
      />
    </View>
  );
}
