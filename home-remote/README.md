# Home Remote

One HTML5 web app for your **Logitech Harmony hubs** and **Denon (or Marantz) AV receivers**. It runs on a phone, tablet, or desktop and can be added to your home screen like an app.

- **Activities:** start or stop any Harmony activity on any hub, with live status.
- **Remote:** a D-pad, volume and channel rockers, transport keys, a number pad, and every command of the running activity. Hold a button to repeat it. You can point the volume buttons at a Denon receiver instead of the Harmony.
- **Receiver:** power, master volume (buttons plus a slider, in 0.5 steps), mute, input, sound mode, custom shortcut buttons, and Zone 2 control.
- **Devices:** every device on every hub, with all of its raw commands.
- **Scenes:** one tap runs a Harmony activity *and* receiver commands, e.g. "Movie Night" starts the activity, switches the AVR to Blu-ray, sets Movie mode, and sets volume to 45.
- Live two-way status: changes made with the physical remote or the receiver's front panel show up right away.

## Why there is a small server

Browsers can't talk to these devices directly. The Harmony hub's local API needs a handshake that browsers block, and Denon receivers don't send CORS headers. So `server.js` runs on any always-on machine on your home network (a Raspberry Pi, NAS, Mac mini, or PC). It talks to the devices and serves the web app. It has **no dependencies**, only Node.js 22 or newer.

## Setup

1. Install [Node.js](https://nodejs.org) 22+.
2. Give your hubs and receivers fixed IP addresses (a DHCP reservation in your router).
3. Turn on network control in the receiver: **Setup → Network → Network Control → Always On**. Without it, the receiver can't be woken from standby over the network.
4. Copy the example config and edit it:
   ```sh
   cd home-remote
   cp config.example.json config.json
   ```
5. Start it:
   ```sh
   npm start
   ```
6. On your phone, open `http://<server-ip>:8080`. To install it, tap **Share → Add to Home Screen** on iOS, or **⋮ → Install app** in Chrome on Android.

## Configuration (`config.json`)

| Key | Meaning |
| --- | --- |
| `port`, `bind` | Where the web app listens (default `8080` on all interfaces). |
| `harmonyHubs[]` | `name`, `host`. Optional: `port` (default 8088), and `volumeReceiver`, the index of a receiver whose volume the Remote tab's volume buttons control by default. |
| `harmonyHubs[].linkedReceivers` | Receivers that follow this hub, e.g. `[{ "denon": 1, "input": "Buttkickers" }]`. When any activity starts, from the app or the physical remote, each one powers on and switches to `input` (optional; a code or the name set on the receiver). When the hub turns off, each one goes to standby. Restarting the server never switches anything by itself. |
| `harmonyHubs[].intensity` | Adds a second volume control under this hub's Remote tab, e.g. `{ "denon": 1, "label": "ButtKicker intensity" }`. |
| `denonReceivers[]` | `name`, `host`, `protocol` (`telnet` or `http`), `zones` (`["main","zone2"]`), `maxVolume` (a safety cap for the slider and scenes, default 80). Optional: `inputs`, `soundModes`, `extraButtons`. |
| `scenes[]` | `name`, `icon`, and `steps`, run in order (see below). |

**Inputs and sound modes** are lists of `{ "code": "...", "label": "..." }`. Use the receiver's input codes: `SAT/CBL`, `GAME`, `MPLAY`, `BD`, `DVD`, `TV`, `AUX1`, `CD`, `PHONO`, `TUNER`, `NET`, `BT`, `USB/IPOD`, and so on. The labels can be anything, such as "Apple TV".

If you leave `inputs` out, a telnet-connected receiver supplies its own list: the names you gave inputs on the receiver, without the inputs you hid with Source Delete. If you renamed an input but don't know its code, refer to it by that name with `{ "name": "Buttkickers" }` and the app looks up the code when it connects. Use `"soundModes": []` or `"extraButtons": []` to hide those sections for a receiver.

**Extra buttons** send any raw Denon command, for example `{ "label": "Night Mode", "cmd": "PSDYNVOL HEV" }`. See Denon's "AVR control protocol" PDF for your model for the full command list.

**Scene steps**
```jsonc
{ "harmony": 0, "activity": "Watch a Movie" }  // activity label or id; "off" turns the hub off
{ "harmony": 0, "device": "Samsung TV", "command": "InputHdmi2" }
{ "denon": 0, "cmd": "SIBD" }                   // any raw Denon command
{ "denon": 0, "volume": 45 }                    // add "zone": "zone2" for Zone 2
{ "delay": 1500 }                               // milliseconds
```

### Telnet or HTTP?
- **telnet** (default, port 23): instant two-way updates. Denon allows **only one telnet connection at a time**. If Home Assistant or another tool already holds it, use `http` for that receiver.
- **http**: polls every 3 seconds. Some 2016+ models answer on port **8080** instead of 80; set `"port": 8080` if 80 doesn't work. Sound mode isn't reported over HTTP.

## Troubleshooting
- **Harmony stays offline:** check that the hub's IP is reachable on port 8088. Logitech has discontinued Harmony, but hubs still respond to this local API. If the Harmony app shows an "XMPP" option, enabling it doesn't hurt.
- **Activities show but commands do nothing:** tap **↻ Reload** on the Devices tab after changing your Harmony setup in the Harmony app.
- **The app opens on the PC but not on your phone (Windows):** allow port 8080 through the firewall. Run this in PowerShell as administrator, and make sure the network is set to *Private* in Settings → Network & internet:
  `New-NetFirewallRule -DisplayName "Home Remote" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private`
- **Receiver offline in standby:** set Network Control to *Always On* (step 3).

## Security
The app has no login and is meant for your home LAN only. Don't forward its port to the internet. For remote access, use a VPN such as Tailscale or WireGuard.

## Running it at boot (Windows)
1. Close any command window where you ran `npm start`.
2. In the `windows` folder, double-click **`install-startup.cmd`** and approve the administrator prompt. If Windows warns that the file came from the internet, choose **Run**.

This creates a scheduled task named **Home Remote**. It starts the server 30 seconds after Windows boots, before anyone signs in, with no window open, and restarts it if it ever stops. Output goes to `server.log` in the `home-remote` folder.

- **After editing `config.json`**, run `install-startup.cmd` again to restart the server with the new settings.
- **If you move the folder**, run `install-startup.cmd` again from its new location.
- **To stop it and remove it from startup**, run **`uninstall-startup.cmd`**.

Phones still need the firewall to allow port 8080 (see Troubleshooting).

## Running it at boot (Linux / Raspberry Pi)
```ini
# /etc/systemd/system/home-remote.service
[Unit]
Description=Home Remote
After=network-online.target

[Service]
WorkingDirectory=/home/pi/home-remote
ExecStart=/usr/bin/node server.js
Restart=always
User=pi

[Install]
WantedBy=multi-user.target
```
Then run `sudo systemctl enable --now home-remote`.
