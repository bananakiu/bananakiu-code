# Bananakiu Code

Bananakiu Code is an unofficial personal source fork of T3 Code. T3 Tools, Inc. does not maintain, sponsor, or endorse this fork.

The fork is based on upstream stable [v0.1.13](https://github.com/pingdotgg/t3code/releases/tag/v0.1.13), commit [`bc0f04da94f64b5e487c598761a43b4cf06b2ac9`](https://github.com/pingdotgg/t3code/commit/bc0f04da94f64b5e487c598761a43b4cf06b2ac9). Its focus is a side-by-side macOS edition with hands-free conversations in saved, writable T3 threads and Read Aloud for saved assistant replies. It uses the native ChatGPT login of an existing Codex CLI installation and Codex’s experimental realtime transport. Account eligibility and usage limits apply. [Codex voice](https://learn.chatgpt.com/docs/features/voice)

## Voice calls and Read Aloud

Open a saved conversation in Bananakiu Code, click the waveform or press **F8**, and allow microphone access. If the chat is brand new, send its first message first. Speak normally, pause to send, and speak again to interrupt playback. **Stop** or **F8** releases the microphone. Tasks already sent to the thread continue there.

On a host with native Codex voice the app uses the existing Codex realtime session. For other writable chats, including Claude, Neon and chats opened from a paired stock Beta, the Mac transcribes speech locally with Whisper. Each utterance goes to the original thread using its existing provider and model. Bananakiu speaks that turn’s actual reply with ChatGPT and checks the recording locally. Complex text can take longer to verify or be unavailable as speech. The voice connection uses the local ChatGPT-signed-in Codex CLI and the same local tools listed below for Read Aloud. The conversation provider uses its existing account and permissions.

The macOS edition keeps the previous local sibling’s data directory, desktop profile, and pairing-link scheme for compatibility. It can run alongside the signed upstream app with its own local server. To view the same live threads from both apps, pair both clients to one server. For hands-free conversation on a paired server, grant permission to operate threads. Read-only connections can still use Read Aloud. [Upstream remote access guide](./docs/user/remote-access.md)

To hear a completed assistant reply, click its speaker button or right-click the reply and choose **Read aloud**. This works for replies already loaded in Bananakiu Code, including replies from other providers and from a paired signed T3 Code Beta host. Playback uses Bananakiu Code’s local host and its signed-in Codex CLI account, so the source host only needs to supply the message. Read Aloud generates a recording in a separate playback session and leaves the microphone off. It does not send a new message to the source thread.

The desktop app transcribes the recorded audio locally and compares it with the displayed message before playback. It reports an error if the verifier is unavailable or the speech cannot be verified. You can stop preparation or playback, change the speed, and replay the verified clip while it is buffered.

Read Aloud currently requires Codex CLI **0.172.0** on the machine that runs playback. The official app-server’s realtime and hook interfaces are experimental. This edition accepts the exact release tested for playback’s temporary hook approval and blocked test turn. Run `codex --version` on that machine if the app reports an unsupported CLI.

### Set up the optional offline verifier on macOS

Install [Whisper.cpp](https://formulae.brew.sh/formula/whisper.cpp) and [FFmpeg](https://formulae.brew.sh/formula/ffmpeg) with Homebrew. The app looks for the `whisper-cli` and `ffmpeg` binaries in `/opt/homebrew/bin` and then `/usr/local/bin`.

```sh
brew install whisper.cpp ffmpeg
```

Place the [multilingual Whisper small model from the whisper.cpp project](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-small.bin) at `~/Library/Application Support/Bananakiu Code/whisper/ggml-small.bin`. This download checks the published SHA-256 before moving the file into place.

```sh
(
  set -eu
  model_dir="$HOME/Library/Application Support/Bananakiu Code/whisper"
  mkdir -p "$model_dir"
  cd "$model_dir"
  partial="$(mktemp .ggml-small.XXXXXX)"
  trap 'rm -f "$partial"' EXIT
  curl --fail --location --proto '=https' --proto-redir '=https' \
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin' \
    --output "$partial"
  printf '%s  %s\n' '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b' "$partial" \
    | shasum -a 256 -c -
  mv "$partial" ggml-small.bin
)
```

To reuse a different local model, set `T3_READ_ALOUD_WHISPER_MODEL` to its absolute path in the environment that launches the desktop app. An explicit override takes priority and must point to an existing file. Optionally place the [English-only small model](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-small.en.bin) in the same directory as `ggml-small.en.bin`. The app can also reuse the English-only model in `~/.cache/hyperframes/whisper/models/`. When both models are available and there is no override, the app detects the language from the audio and uses the English-only model for English. Other languages use the multilingual model. A single installed model works on its own. Bananakiu Code leaves tool installation and model downloads to you.

## Build from source

This is a source fork. For the packaging target used by this edition, build locally with the repository’s macOS artifact script and a `-pr.livevoice.<number>` version, for example:

```sh
vp run dist:desktop:artifact --platform mac --target dmg --arch arm64 --build-version 0.1.13-pr.livevoice.5
```

For upstream upgrades and local rollback, follow the [edition update guide](./docs/operations/edition-updates.md).

## Credits

T3 Code was created by T3 Tools, Inc. and its contributors. The voice implementation builds on [Jake Leventhal’s cross-client voice work](https://github.com/pingdotgg/t3code/pull/29394) and [Romil Bijarnia’s completed-handoff history repair](https://github.com/jakeleventhal/t3code/pull/7). See the [MIT license](./LICENSE) and [upstream trademark policy](./TRADEMARK.md).
