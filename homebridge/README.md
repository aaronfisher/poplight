# homebridge-poplight

[Homebridge](https://homebridge.io) plugin that puts [Poplight](https://thepoplight.com)
rechargeable Bluetooth wall sconces in Apple Home. It talks to the lights directly over
Bluetooth LE using the reverse-engineered protocol in
[PROTOCOL.md](https://github.com/aaronfisher/poplight/blob/main/PROTOCOL.md). No cloud, no
account, no official app.

Each light becomes:

- a **Lightbulb**: on/off, brightness 1 to 99, colour temperature snapped to the light's warm,
  neutral and cool steps
- a **Battery** service: level and a low-battery flag
- optionally a **Battery** tile and a **Battery Low** contact sensor that Home can notify on

Not affiliated with Poplight.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Configuration](#configuration)
- [Low-battery alerts](#low-battery-alerts)
- [Raspberry Pi notes](#raspberry-pi-notes)
- [Troubleshooting](#troubleshooting)
- [How it behaves](#how-it-behaves)
- [Command line](#command-line)
- [Development](#development)

## Requirements

- Homebridge 1.8+ or 2.x, Node 20, 22 or 24.
- A Bluetooth adapter within about 10 m of the lights, on a Mac or on a Raspberry Pi or other
  Linux machine. On a Pi, use a **Bluetooth 5 USB dongle**; see
  [Raspberry Pi notes](#raspberry-pi-notes).
- Each light accepts **one** connection. Quit the official Poplight app and the Poplight Mac
  app on every device in range while Homebridge runs.

## Install

### Raspberry Pi, in one step

On a fresh Raspberry Pi OS Lite with SSH:

```sh
curl -fsSL https://raw.githubusercontent.com/aaronfisher/poplight/main/homebridge/scripts/pi-install.sh | sudo bash
```

The script installs Homebridge, builds and installs this plugin, grants Node raw Bluetooth
access, stops `bluetoothd` so the plugin owns the adapter, installs a small unit that unblocks
and powers the adapter on whenever it appears, and adds the Poplight platform to `config.json`.
Run it again to update. Then open `http://<pi>:8581` and pair the bridge in Home.

### From source

```sh
git clone https://github.com/aaronfisher/poplight.git
cd poplight/homebridge
npm install && npm run build && npm link
```

Then add the platform to your Homebridge `config.json` (see below) and restart Homebridge.

### Permissions

- **macOS:** the process running Homebridge (Terminal, or the Node binary) must be allowed to
  use Bluetooth in System Settings → Privacy & Security → Bluetooth.
- **Linux:** give Node the raw Bluetooth capability, or run as root. The Pi script does this
  for the Homebridge service.

  ```sh
  sudo setcap cap_net_raw+eip $(eval readlink -f $(which node))
  ```

## Configuration

The plugin has a settings form in the Homebridge UI. The same thing as JSON:

```json
{
  "platform": "Poplight",
  "autoDiscover": true,
  "connection": "onDemand",
  "idleDisconnectSeconds": 30,
  "batteryPollMinutes": 60,
  "lowBatteryThreshold": 50,
  "batterySensor": true,
  "lowBatterySensor": true,
  "lights": [
    { "id": "8cc00fe3…", "name": "Bedroom left" }
  ]
}
```

Only `"platform": "Poplight"` is required.

| Option | Default | What it does |
|---|---|---|
| `autoDiscover` | `true` | Add every `POP_Light` that comes into range. Each light's id is logged when it is found. |
| `lights` | none | `id` and `name` pairs. Use it to name lights, or with `autoDiscover: false` to add only these. |
| `connection` | `onDemand` | `onDemand` connects for a command and lets go when idle. `persistent` holds a connection to every light. See below. |
| `idleDisconnectSeconds` | 30 | On demand only: how long the connection is kept after the last command, so follow-up adjustments are instant. |
| `batteryPollMinutes` | 60 on demand, 5 persistent | How often to ask each light for its battery level. On demand each poll is a connection of a few seconds. The level is also read whenever a light is connected for a command. |
| `lowBatteryThreshold` | 25 | At or below this the battery is flagged low. See [Low-battery alerts](#low-battery-alerts). |
| `batterySensor` | off | Adds a "<light> Battery" tile, a humidity-style sensor whose value is the battery percentage. |
| `lowBatterySensor` | off | Adds a "<light> Battery Low" contact sensor that opens at the threshold. |
| `bindings` | `default` | Bluetooth driver. On Linux without BlueZ's daemon, or in Docker, use `hci` (raw socket). `dbus` uses BlueZ. The adapter index can be set with the `NOBLE_HCI_DEVICE_ID` environment variable. |

Turning `batterySensor` or `lowBatterySensor` off removes its tiles on the next restart.

### On demand or persistent

- **`onDemand`** (default) keeps the lights' standby battery life. The first command after idle
  typically takes about a second: a light advertises every 0.75 s, the adapter has to hear one
  advertisement to connect, and the command follows a third of a second later. Every
  advertisement the adapter misses adds 0.75 s. Commands sent while the connection is still up
  arrive in about 50 ms. HomeKit shows the new state straight away, and the tile is put back if
  the light cannot be reached.
- **`persistent`** makes every command instant, at a price. The light asks for a 15 ms
  connection interval with no latency, so its radio wakes about 67 times a second around the
  clock. In testing, two lights went from 100% to 50% in a day that way.

## Low-battery alerts

A Poplight gives no warning before it runs flat, and a flat light simply stops responding.
To be told in time:

1. Set `lowBatterySensor` to `true` and restart Homebridge. A "<light> Battery Low" contact
   sensor appears for each light.
2. In the Home app, open that sensor's settings, choose **Status and Notifications**, and turn
   on **Activity Notifications**. Do this for each light.
3. Home then sends "<light> Battery Low was opened" when the battery reaches the threshold.
   The sensor can also start automations.

Choosing the threshold: the light reports 100, 75, 50, 25 or 1, and the figure follows the cell
voltage, so it drops while the lamp is lit and recovers when it is off. In daily use a
threshold of 25 has meant under a day of warning and 50 about two days.

The sensor stays open until the light reads 100% again, so it does not flicker with the lamp.

## Raspberry Pi notes

**Use a Bluetooth 5 dongle (tested 2026-11-07).** The onboard Bluetooth 4.x radios of a Pi
Zero 2 W and a Pi 3 Model B never received a single advertisement from a Poplight, even from
one foot away, while hearing dozens of other devices. A TP-Link UB500 (Realtek RTL8761BU) on
the same Pi 3 B hears both lights from 15 feet at -75 to -86 dBm and runs them reliably. The
Realtek firmware ships with Raspberry Pi OS, so the dongle works as soon as it is plugged in.
Pi 4 and 5 onboard radios are Bluetooth 5 and should be fine, though untested.

1. Add `dtoverlay=disable-bt` to `/boot/firmware/config.txt` so the dongle is the only
   adapter, and reboot. If `lsusb` then shows no devices at all, check for a leftover
   `dtoverlay=dwc2` line or `modules-load=dwc2,g_ether` in `cmdline.txt` from a USB-gadget
   setup: on a Pi 3 those put the single USB controller in peripheral mode and switch every
   port off.
2. The installer's `bt-adapter-up@` unit handles the rest (`rfkill unblock` and
   `hciconfig up`). A freshly plugged dongle otherwise stays soft-blocked and noble reports
   "Timeout waiting for Noble to be powered on".

**Placement decides response time.** At -76 to -86 dBm the adapter on the test Pi heard about
four advertisements in ten, and commands took anywhere from 0.4 s to 3.5 s. Moving the adapter
closer to the lights, or onto a short USB extension lead away from the Pi and its Wi-Fi
antenna, is the cheapest speed-up there is. A wired network connection may help as well, since
the Pi's own 2.4 GHz Wi-Fi transmits right next to the dongle; that part is not measured.

**Synology.** Running on a Synology NAS with a USB dongle is possible in theory but blocked in
practice on most models, which ship no Bluetooth kernel modules. See
[docs/synology.md](https://github.com/aaronfisher/poplight/blob/main/homebridge/docs/synology.md).

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| A light shows "No Response" after charging | A Poplight does not advertise once its battery is back in until its button is pressed | Press the light's power button once |
| A light shows "No Response" after the Pi rebooted or the adapter was reset | After an abrupt link loss a light has been seen to stop advertising | Press the light's power button once, or power-cycle it |
| A light shows "No Response" and its battery tile reads 1% | The battery is flat | Charge it, then press the power button |
| No "Found Poplight" line in the log for any light | The adapter cannot hear them | Check the dongle (see above), move it closer, and make sure no other app is connected to the lights |
| "Timeout waiting for Noble to be powered on" | The adapter is soft-blocked or down | `rfkill unblock bluetooth`, then `hciconfig hci0 up`; the Pi script installs a unit that does this |
| "Scan failed: scan start timed out" once at startup | Seen on Linux right after a restart; lights are still found | Nothing; the plugin retries after 10 s |
| The first command after a while is slow | Advertisements are being missed | See "Placement" above |

## How it behaves

- The light never reports on/off, brightness or warmth, so HomeKit shows the last value the
  plugin sent. Pressing the physical button is invisible to Home.
- The light's sleep timer has no HomeKit equivalent and is not exposed. Use a Home automation
  instead.
- After the first connection to a light the plugin keeps the three attribute handles it needs
  and reconnects without rediscovering them. If a new link does not answer, the plugin drops it
  and connects again rather than waiting on it.
- On the Linux HCI binding the plugin changes two things about how noble opens a connection
  (`tuneHciConnect` in `src/ble.ts`). noble resets the controller before a connection when no
  other link is up, which on demand means before nearly every command; the RTL8761B in the
  UB500 eventually stops answering one of those resets, and the kernel then resets the USB
  device and gives it a new `hciN` index. noble also asks the kernel to make the connection
  first and waits two seconds for it, which never succeeds without `bluetoothd`. The plugin
  skips the reset and connects on the LE 1M PHY only, which avoids the detour. If a future
  noble no longer has the internals this relies on, the plugin logs a warning and connects the
  slow way.
- In persistent mode, lights reconnect automatically with backoff after going out of range or
  being switched off.

## Command line

The package also installs `poplight-cli`, which drives a light with the same Bluetooth code as
the plugin. Stop Homebridge first; a light takes one connection.

```sh
poplight-cli scan                         # list lights in range (10 s)
poplight-cli [--id <id>] on | off
poplight-cli [--id <id>] brightness 1..99
poplight-cli [--id <id>] warmth warm|neutral|cool
poplight-cli [--id <id>] timer <minutes>
poplight-cli [--id <id>] battery
```

Without `--id` the first light found is used.

## Development

```sh
npm install
npm test                     # compile, then unit tests for the protocol, the link and the sensors
npm run homebridge           # run Homebridge from ./.homebridge with this plugin loaded
```

Layout:

```
src/protocol.ts     byte codec, no Bluetooth; mirrors PoplightKit's Protocol in ../macos
src/ble.ts          scanner and per-light link on @stoprocent/noble
src/accessory.ts    the Lightbulb and Battery services
src/sensors.ts      the optional battery tile and Battery Low contact sensor
src/platform.ts     Homebridge dynamic platform and config
src/cli.ts          poplight-cli
scripts/pi-install.sh
docs/synology.md
```

Changes are listed in [CHANGELOG.md](https://github.com/aaronfisher/poplight/blob/main/homebridge/CHANGELOG.md).
MIT licensed.
