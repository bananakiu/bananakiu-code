# Bananakiu Code

Bananakiu Code is an unofficial personal source fork of T3 Code. T3 Tools, Inc. does not maintain, sponsor, or endorse this fork.

The fork is based on upstream stable [v0.1.13](https://github.com/pingdotgg/t3code/releases/tag/v0.1.13), commit [`bc0f04da94f64b5e487c598761a43b4cf06b2ac9`](https://github.com/pingdotgg/t3code/commit/bc0f04da94f64b5e487c598761a43b4cf06b2ac9). Its focus is a side-by-side macOS edition with two-way voice in an existing Codex thread. It uses the native ChatGPT login of an existing Codex CLI installation and Codex’s experimental realtime transport. Account eligibility and usage limits apply. [Codex voice](https://learn.chatgpt.com/docs/features/voice)

## Use a local build

Open a saved Codex thread, then click the waveform or press **F8** to start or stop the call. On the first call, allow microphone access. A signed-in native Codex provider and a saved Codex conversation are required.

The macOS edition keeps the previous local sibling’s data directory, desktop profile, and pairing-link scheme for compatibility. It can run alongside the signed upstream app with its own local server. To view the same live threads from both apps, pair both clients to one server. Voice requires a voice-enabled host, so pairing to a stock upstream server shares its threads without enabling voice there. [Upstream remote access guide](./docs/user/remote-access.md)

This is a source fork. For the packaging target used by this edition, build locally with the repository’s macOS artifact script and a `-pr.livevoice.<number>` version, for example:

```sh
vp run dist:desktop:artifact --platform mac --target dmg --arch arm64 --build-version 0.1.13-pr.livevoice.2
```

## Credits

T3 Code was created by T3 Tools, Inc. and its contributors. The voice implementation builds on [Jake Leventhal’s cross-client voice work](https://github.com/pingdotgg/t3code/pull/29394) and [Romil Bijarnia’s completed-handoff history repair](https://github.com/jakeleventhal/t3code/pull/7). See the [MIT license](./LICENSE) and [upstream trademark policy](./TRADEMARK.md).
