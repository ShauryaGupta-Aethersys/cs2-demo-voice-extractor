# CS2 Demo Voice Extractor

Upload a CS2 FACEIT demo and get each player's voice comms as audio, plus the text chat. It runs on your own computer and nothing is uploaded anywhere.

> **Only FACEIT demos work.** Premier demos don't store voice chat data, so there is nothing in them to extract.

## Setup

You need [Node.js](https://nodejs.org) **22.15 or newer**. The LTS installer from their site is fine. To check what you have:

```
node --version
```

1. **Get the code.** Either clone it:

   ```
   git clone https://github.com/ShauryaGupta-Aethersys/cs2-demo-voice-extractor.git
   cd cs2-demo-voice-extractor
   ```

   or click **Code > Download ZIP** at the top of this page, extract it, and open a terminal in the extracted folder.

2. **Install the one dependency** (only needed the first time):

   ```
   npm install
   ```

3. **Start it:**

   ```
   npm start
   ```

4. Open **http://localhost:5181** in your browser.

Leave the terminal open while you use the app, and press `Ctrl+C` in it to stop. To run it again later, repeat steps 3 and 4.

If PowerShell says running scripts is disabled, use `npm.cmd install` and `npm.cmd start` instead.

## Using it

1. On the FACEIT match room page, download the demo.
2. Drop the file into the app, or click the box to pick it. `.dem`, `.dem.gz` and `.dem.zst` all work, so there's no need to extract it first.
3. After a few seconds you'll see every player with their talk time and an audio player.

- **Clips** lists everything a player said, by round. Click one to play just that part. Hover over it for its demo tick, which you can jump to in the CS2 console with `demo_gototick <tick>`.
- **Download** saves a player's full track with the silence between clips cut out. Tracks are `.ogg` (Opus), copied from the demo without re-encoding.
- **Match chat**, or **Chat** on a player's row, shows the text chat and can save it as `.txt`.
- **History** keeps past matches until you delete them.

## Good to know

- Demos only contain all-chat. Team text chat is never recorded.
- Demos don't store when the match was played. The app shows the demo file's date, which is usually when you downloaded it, and links to the FACEIT match room if the file still has its original name.
- Results are saved in the `data` folder, a few MB per match. The demo itself isn't kept.
- The app only accepts connections from your own computer.

## Settings

Set these environment variables before `npm start` if you need them:

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `5181` | Port the app runs on |
| `DATA_DIR` | `data` in this folder | Where results are saved |

For example, in PowerShell:

```
$env:PORT = 8080; npm start
```

## Credits

Player names, teams, rounds and chat are read with [demoparser2](https://github.com/LaihoE/demoparser).

## Licence

[MIT](LICENSE)
