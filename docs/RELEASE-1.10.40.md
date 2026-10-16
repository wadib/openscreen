# Openscreen 1.10.40

## Attach a sound file to a project

- A new **Attach Sound File** button (♫) in the timeline toolbar opens a file picker for MP3, WAV, M4A, AAC, OGG, Opus, FLAC and WebM audio. The file is placed at the playhead.
- Each attached file gets its own **Audio** lane showing its waveform where it plays, with:
  - **Mute** and **Level** (0–200 %; the preview plays at most 100 %, the export uses the full level);
  - **Start**, in seconds, for where the sound begins on the recording. A negative start skips into the file;
  - a button that moves the start to the playhead;
  - **Remove**.
- You can attach several files, for example music plus a separate voice-over.
- Attached sound follows the recording's timeline, like the separate microphone track: trims cut it and speed regions change its rate. It plays in the preview and is mixed into MP4 exports.
- Attached files are saved in the project. Saving also stores each file's path relative to the project, so a project folder copied to another machine (Windows to the Z13, say) still finds its sound files.
- Projects with attached sound cannot use **Export original**, because that copies the recording without re-encoding the audio.
- Studio MCP opens projects with attached sound and checks their paths against its allowed folders, like other media.

## Verification

- `tsc --noEmit` clean. Biome: no new warnings. Full suite: 81 test files, 544 tests passed (1 skipped), including new tests for saving and loading attached audio, portable paths, and the export fast-path check. i18n: the new strings are in all 13 locales.
- Exported through Studio a 6 s silent test recording with a 2 s 440 Hz tone attached at 2 s, then measured the export's level every 250 ms:
  - no speed regions: silent until 2.0 s, tone from 2.0 to 4.0 s at the source level (−21 dB RMS), silent after;
  - with a 2× speed region on the first second: the output is 5.5 s and the tone plays from 1.5 to 3.5 s, as expected.
- The timeline lane showed the tone's waveform from 2.0 s to 4.0 s.
- Not checked by ear: preview playback of the attached sound, and the native file picker.

## Build scope

Windows x64 installer and Linux AppImage, deb and pacman packages, built from the same source.

## Delivery

- Windows installer: `C:\REPOS\openscreen\release\1.10.40\Openscreen-Windows-x64-1.10.40-Installer.exe`, 346,686,901 bytes, SHA256 `4DB0AA275198E383033CB8B6EF390C82A982E0341DFCF46EAF76541DE48623D2`. Packaged executable version 1.10.40. Authenticode: NotSigned. Built to `D:\REPOS\openscreen-release\1.10.40`.
- Linux: not built yet. The Z13 was offline at release time (Tailscale offline, SSH refused on the LAN). Build it from this commit with `git archive` once the Z13 is reachable.
- Component manifest: studioMcp 1.0.0, captureEngine / blurry / cameraControls 1.10.40.
