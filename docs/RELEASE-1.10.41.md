# Openscreen 1.10.41

## Export on another computer

The Export panel has a new **Export on** choice: Auto, This PC, or another computer. With the SSH name of a Linux computer filled in, MP4 exports render there and the video comes back to this PC. Auto falls back to this PC, and says why, whenever the other computer cannot take the export. See [remote-export.md](remote-export.md).

- New `--render-settings <file.json>` for command-line export: the cursor and preview settings that the editor does not store in projects. The other computer uses it to produce the same video.
- Command-line export now waits for the recording's cursor data before it starts.
