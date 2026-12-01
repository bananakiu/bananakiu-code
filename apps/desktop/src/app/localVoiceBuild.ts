export const LOCAL_VOICE_APP_NAME = "Bananakiu Code";
// Keep the existing sibling’s profile directory and macOS storage identity.
export const LOCAL_VOICE_LEGACY_NAME = "T3 Live Voice";
export const LOCAL_VOICE_APP_ID = "com.t3tools.t3code.live-voice.local";
export const LOCAL_VOICE_APP_SCHEME = "t3livevoice";

export function isLocalVoiceBuild(version: string): boolean {
  return /-pr\.livevoice\.\d+$/.test(version);
}
