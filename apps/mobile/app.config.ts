import type { ExpoConfig } from 'expo/config';

/**
 * Pocket Agent for Android and iOS.
 *
 * EXPO_PUBLIC_API_URL: the API this build talks to (default: the hosted one).
 * POCKET_AGENT_ALLOW_HTTP=1: allow plain http (a local API on an emulator); never for a release.
 * GOOGLE_SERVICES_JSON: path to the Firebase config that turns on push on Android.
 */
const allowHttp = process.env.POCKET_AGENT_ALLOW_HTTP === '1';
/**
 * POCKET_AGENT_VARIANT=crypto-check: a test build that only runs the encryption check (Milestone 5,
 * phase 1). Its own package id, name and scheme, so it installs next to the real app without
 * touching it; no push, no over-the-air updates, never released.
 */
const cryptoCheck = process.env.POCKET_AGENT_VARIANT === 'crypto-check';
/**
 * POCKET_AGENT_VARIANT=workflow-test: the full app as a test build for checking new screens on a
 * phone against a test API (EXPO_PUBLIC_API_URL). Its own package id, name and scheme, so it
 * installs next to the real app; no push, no over-the-air updates, never released.
 */
const workflowTest = process.env.POCKET_AGENT_VARIANT === 'workflow-test';
const testBuild = cryptoCheck || workflowTest;
const BRAND = '#ee6a1b';

const config: ExpoConfig = {
  name: cryptoCheck ? 'PA Encryption Check' : workflowTest ? 'PA Workflow Test' : 'Pocket Agent',
  slug: 'pocket-agent',
  owner: 'pocket-agents-team',
  version: '2.8.2',
  orientation: 'portrait',
  icon: './assets/images/icon.png',
  scheme: cryptoCheck ? 'pocketagentcheck' : workflowTest ? 'pocketagenttest' : 'pocketagent',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: 'com.mrcodium.pocketagent',
    supportsTablet: false,
  },
  android: {
    package: cryptoCheck
      ? 'com.mrcodium.pocketagent.cryptocheck'
      : workflowTest
        ? 'com.mrcodium.pocketagent.workflowtest'
        : 'com.mrcodium.pocketagent',
    versionCode: 17,
    // Firebase config for push (Firebase console → project settings → the Android app). Locally:
    // GOOGLE_SERVICES_JSON=./google-services.json; on EAS: a file environment variable of that name.
    ...(process.env.GOOGLE_SERVICES_JSON && !testBuild
      ? { googleServicesFile: process.env.GOOGLE_SERVICES_JSON }
      : {}),
    // The logo (brand/pa-logo.svg, rendered by brand/render-logo.mjs): its mark over the tile's own gradient,
    // and the mark alone for Android 13+ themed icons.
    adaptiveIcon: {
      backgroundColor: '#000000',
      backgroundImage: './assets/images/adaptive-background.png',
      foregroundImage: './assets/images/adaptive-foreground.png',
      monochromeImage: './assets/images/adaptive-monochrome.png',
    },
    softwareKeyboardLayoutMode: 'resize',
    // Installing a new version of this app from inside it (Profile → Update): Android still asks
    // you, and installs it only if it is signed with the same key as the app already here.
    permissions: ['android.permission.REQUEST_INSTALL_PACKAGES'],
    // Added by libraries but never used: no drawing over other apps, no writing to shared storage
    // (photos are picked with the system picker). The microphone is used only while you dictate a
    // message (modules/speech-input), and asked for the first time you tap the mic.
    blockedPermissions: [
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.WRITE_EXTERNAL_STORAGE',
    ],
  },
  plugins: [
    'expo-router',
    [
      'expo-splash-screen',
      { backgroundColor: '#0a0a0b', image: './assets/images/splash-icon.png', imageWidth: 96 },
    ],
    'expo-secure-store',
    [
      'expo-build-properties',
      {
        android: {
          usesCleartextTraffic: allowHttp,
          // Release builds are shrunk by R8. The home-screen widget is driven by Android (receiver,
          // WorkManager job, headless JS service) and names itself by its class name, so its code
          // must stay as it is.
          extraProguardRules: [
            '-keep class com.reactnativeandroidwidget.** { *; }',
            '-keep class com.mrcodium.pocketagent.widget.** { *; }',
          ].join('\n'),
        },
      },
    ],
    // Push: the server sends through Firebase; Android needs google-services.json next to this
    // file (Firebase console → project settings → the Android app). Without it the app still
    // works, only the phone's own notifications are off.
    ['expo-notifications', { icon: './assets/images/notification-icon.png', color: BRAND }],
    // "Continue with Google" (uses the Firebase project's OAuth clients from google-services.json).
    '@react-native-google-signin/google-signin',
    // Reading a PC's pairing QR code (Devices → Scan the PC's QR code). The microphone stays
    // available for dictation (recordAudioAndroid), not for the camera.
    [
      'expo-camera',
      {
        cameraPermission: 'Pocket Agent uses the camera to scan the QR code your PC shows when connecting.',
        recordAudioAndroid: true,
      },
    ],
    // Attaching photos to a message (the chat's + button).
    [
      'expo-image-picker',
      {
        photosPermission: 'Pocket Agent sends the photos you pick to Claude on your PC.',
        cameraPermission: 'Pocket Agent sends the photos you take to Claude on your PC.',
        // Photos only, never video. (The microphone is for dictation: modules/speech-input.)
      },
    ],
    // The home-screen widgets (Android): agent usage of your PC, and activity across agents.
    [
      'react-native-android-widget',
      {
        fonts: [
          './node_modules/@expo-google-fonts/geist/400Regular/Geist_400Regular.ttf',
          './node_modules/@expo-google-fonts/geist/500Medium/Geist_500Medium.ttf',
          './node_modules/@expo-google-fonts/geist/600SemiBold/Geist_600SemiBold.ttf',
        ],
        widgets: [
          {
            name: 'Usage',
            label: 'Agent usage',
            description: 'Usage of the coding agents on your PC: Claude and Codex limits, OpenCode cost.',
            minWidth: '250dp',
            minHeight: '210dp',
            targetCellWidth: 4,
            targetCellHeight: 3,
            // Taller than its meters need only looks empty: stops a little past the roomy layout.
            maxResizeHeight: '260dp',
            resizeMode: 'horizontal|vertical',
            updatePeriodMillis: 30 * 60 * 1000,
            // What the widget picker shows: a picture of the widget.
            previewImage: './assets/images/widget-preview.png',
          },
          {
            // Chats still going with any agent, as a messenger lists them (what needs your OK first).
            // The name stays 'Activity': widgets already on home screens keep working.
            name: 'Activity',
            label: 'Agent chats',
            description:
              'Your active chats with any agent: what needs your OK, what is working, the last message.',
            minWidth: '250dp',
            minHeight: '180dp',
            targetCellWidth: 4,
            targetCellHeight: 3,
            resizeMode: 'horizontal|vertical',
            updatePeriodMillis: 30 * 60 * 1000,
            previewImage: './assets/images/widget-preview-chats.png',
          },
        ],
      },
    ],
  ],
  // Over-the-air updates (code only), served by Pocket Agent's own API in Expo's update protocol.
  // Each update is signed on the owner's PC (keys/private-key.pem, never committed); the app holds
  // the certificate and refuses anything not signed by that key, and checks every file's hash. An
  // update targets one app version (a new native build is a new version, installed from the app).
  runtimeVersion: { policy: 'appVersion' },
  updates: {
    enabled: !testBuild,
    url: `${process.env.EXPO_PUBLIC_API_URL || 'https://pocket-agent-api.onrender.com'}/updates/manifest`,
    checkAutomatically: 'ON_LOAD',
    // Start with what is on the phone at once; a new update is used from the next start.
    fallbackToCacheTimeout: 0,
    codeSigningCertificate: './certs/certificate.pem',
    codeSigningMetadata: { keyid: 'main', alg: 'rsa-v1_5-sha256' },
  },
  experiments: { typedRoutes: true, reactCompiler: true },
  // The Expo (EAS) project the cloud builds belong to.
  extra: {
    eas: { projectId: '8fd9b55c-b6d6-49c4-840d-1cafbcbd2822' },
    variant: cryptoCheck ? 'crypto-check' : 'app',
  },
};

export default config;
