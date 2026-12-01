# Updating the Bananakiu macOS edition

Ship from the latest upstream **stable** desktop release. Upstream calls the signed app “T3 Code (Beta)”. A nightly tag or `main` is useful for finding integration work ahead of the next release.

## Prepare a candidate

From a fork checkout, run the following command with Git and the GitHub CLI installed.

```sh
sh scripts/rehearse-edition-update.sh ../bananakiu-candidate
cd ../bananakiu-candidate
```

The script clones the public `edition` branch, prints the exact revisions, and prepares an uncommitted merge in the new directory. “Already up to date” means the edition already contains that upstream revision. Pass `main` or an explicit upstream tag as the second argument to rehearse another target. Resolve any conflicts there. Preserve new upstream behavior alongside the fork changes. Use `git merge --abort` to abandon a pending merge.

## Verify and package

1. Record the two printed SHAs. Update the upstream base in the README for a release candidate, commit the merge locally, then run `vp i` and `vp run check:changed <upstream-sha>`. Check the desktop identity and packaging tests, Codex duplex adapter, voice controller, and Read Aloud tests when resolving conflicts.
2. Build the macOS artifact with the command in the [README](../../README.md). Use the upstream version and a new `-pr.livevoice.<number>` suffix. Record the candidate commit, bundle version, bundle ID, and artifact SHA-256. Preserve the edition name, icon, legacy bundle ID, pairing scheme, and both profile paths.
3. Mount the DMG and run its exact executable against the repository's desktop launch fixture. This exercises migration of an older database and renders a saved reply. On macOS give Electron a temporary profile. Set `T3CODE_PORT` to an unused local port if the usual ports are occupied.

   ```sh
   proof=$(mktemp -d)
   env -u ELECTRON_RUN_AS_NODE T3CODE_DESKTOP_APP_DATA="$proof/profile" node scripts/smoke-desktop-app.ts \
     --executable "$candidate_app/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$candidate_app/Contents/Info.plist")" \
     --artifacts-dir "$proof/results"
   ```

   Set `candidate_app` to the mounted app bundle before running this command. The smoke harness supplies an isolated server home and fixture. Use a disposable paired environment for voice acceptance. Right-click an older assistant reply on another provider’s host, play it with the microphone disabled, change speed, then stop it and compare the original message history. Start and end a duplex call on a voice-enabled Codex host and confirm the conversation still opens.

4. Promote only a verified candidate. Fetch `origin edition` again and check that it is an ancestor of the tested commit. Push that commit to `edition` and install the exact artifact you tested. If the fork moved independently, integrate the new commits and repeat the checks. The fork distributes source through `edition`; upstream release tags and signing workflows belong to the upstream project.

## Install and roll back

Switch locally once the running voice host can be quit. Keep the previous app bundle and a private, consistent backup of its server home and Electron profile made while the app is stopped. Include SQLite sidecars, session grants, and desktop settings. Keep the signed upstream app and its data separate. Open the new bundle and verify the same projects and pairing with an existing thread.

For rollback, quit the candidate and preserve any work created since the upgrade. Restore the previous bundle with its matching pre-upgrade state and reopen the saved thread. Database migrations can make a newer profile unreadable to an older binary. Keep backups, pairing links, and audio evidence outside the public repository.
