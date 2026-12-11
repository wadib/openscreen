# Export on another computer

MP4 exports can be rendered by a faster Linux computer while you keep editing here. Click Export as usual; the finished video lands where you chose to save it.

## Set up

1. Install the same Openscreen version on the Linux computer (pacman or deb package) and log in to its Wayland desktop.
2. Make sure `ssh <name>` connects from this PC without asking for a password (key-based login).
3. In the editor's Export panel, under **Export on**, type that SSH name.

Leaving the name empty turns the feature off.

## Export on

| Choice | What happens |
| --- | --- |
| Auto | Renders on the other computer when it is reachable, plugged in and on the same Openscreen version. Otherwise exports on this PC and says why. |
| This PC | Always renders here. |
| The other computer | Always renders there, also on battery. Reports an error instead of falling back. |

## What it does

1. Checks the other computer over SSH (about 0.2 s; 5 s when it is unreachable).
2. Copies the project, recording and other media to `~/.cache/openscreen-remote/` there. Media that has not changed is not copied again. Folders unused for 14 days are removed the next time something is exported.
3. Runs the [command-line exporter](CLI_EXPORT.md) there, with a separate profile, and shows its progress.
4. Copies the video back. An existing file is replaced only once the new one has arrived completely.

Canceling also stops the render on the other computer.

## Limits

- GIF exports always render on this PC, as do exports started by batch export, the command line or Studio MCP.
- Projects stay on this PC when they use system or added fonts, emoji or non-Latin text in annotations, or a background file stored on this PC, because those could look different on the other computer.
