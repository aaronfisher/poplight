# Changelog

## 0.1.0

First release.

- Lightbulb per light: on/off, brightness 1 to 99, warm / neutral / cool as colour temperature.
- Battery service per light, with an optional battery tile and a Battery Low contact sensor.
  The sensor opens at `lowBatteryThreshold` and stays open until the light reads 100% again.
- Connects on demand by default: a connection per command, released after
  `idleDisconnectSeconds`. A held connection drains a Poplight in about two days;
  `connection: "persistent"` is still available.
- A command after idle typically arrives in about a second on a Raspberry Pi with a Bluetooth 5
  dongle. On the Linux HCI binding the plugin skips noble's controller reset and kernel connect
  detour, and reconnects with saved attribute handles instead of rediscovering.
- A new link that does not answer is replaced after 2 s instead of holding the command for 20 s.
- Works with noble's default, `hci`, `dbus` and macOS bindings; `scripts/pi-install.sh` sets up
  a Raspberry Pi in one step.
- `poplight-cli` for driving a light from a terminal.
