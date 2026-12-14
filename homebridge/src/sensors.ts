import type { PlatformAccessory, Service } from 'homebridge';
import type { PoplightPlatform } from './platform';

export interface SensorContext {
  id: string;
  name: string;
  kind: 'battery' | 'low';
  battery?: number;
  /** 'low' only: the alert is latched on; see `nextLowAlert`. */
  alert?: boolean;
}

/**
 * Whether the low-battery alert should be on after a new reading.
 *
 * The light reports its battery from the cell voltage, which sags while the lamp is lit and
 * recovers when it goes off: one evening's readings can go 25, 1, 25. An alert that followed
 * the reading would open and close with the lamp. So it switches on at the threshold and stays
 * on until the light reads full again, which only a charge does.
 */
export function nextLowAlert(alert: boolean, battery: number, threshold: number): boolean {
  if (battery <= threshold) {
    return true;
  }
  return battery >= 100 ? false : alert;
}

/**
 * Optional companion accessories so the battery is visible without opening the light:
 * - 'battery': a humidity sensor whose value is the battery percentage (shows "75%" on the tile)
 * - 'low': a contact sensor that "opens" when the battery hits the threshold and closes once the
 *   light has been charged (Home can notify on it)
 */
export class BatterySensorAccessory {
  private readonly service: Service;

  constructor(
    private readonly platform: PoplightPlatform,
    public readonly accessory: PlatformAccessory<SensorContext>,
  ) {
    const { Service, Characteristic } = platform.api.hap;
    const ctx = accessory.context;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Poplight')
      .setCharacteristic(Characteristic.Model, ctx.kind === 'battery' ? 'Poplight battery level' : 'Poplight low battery')
      .setCharacteristic(Characteristic.SerialNumber, `${ctx.id}-${ctx.kind}`);

    if (ctx.kind === 'battery') {
      this.service = accessory.getService(Service.HumiditySensor) ?? accessory.addService(Service.HumiditySensor);
      this.service.getCharacteristic(Characteristic.CurrentRelativeHumidity).onGet(() => ctx.battery ?? 100);
    } else {
      this.service = accessory.getService(Service.ContactSensor) ?? accessory.addService(Service.ContactSensor);
      // A sensor cached by an earlier version has a reading but no latch yet.
      ctx.alert ??= ctx.battery !== undefined && ctx.battery <= this.threshold;
      this.service.getCharacteristic(Characteristic.ContactSensorState).onGet(() => this.contactState());
    }
    this.service.setCharacteristic(Characteristic.Name, ctx.name);
    this.service
      .getCharacteristic(Characteristic.StatusLowBattery)
      .onGet(() => this.lowBattery(ctx.battery));
  }

  private get threshold(): number {
    return this.platform.config.lowBatteryThreshold ?? 25;
  }

  private contactState(): number {
    const { ContactSensorState } = this.platform.api.hap.Characteristic;
    return this.accessory.context.alert
      ? ContactSensorState.CONTACT_NOT_DETECTED
      : ContactSensorState.CONTACT_DETECTED;
  }

  private lowBattery(battery: number | undefined): number {
    const { StatusLowBattery } = this.platform.api.hap.Characteristic;
    return battery !== undefined && battery <= this.threshold
      ? StatusLowBattery.BATTERY_LEVEL_LOW
      : StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  update(battery: number): void {
    const ctx = this.accessory.context;
    ctx.battery = battery;
    const { Characteristic } = this.platform.api.hap;
    if (ctx.kind === 'battery') {
      this.service.updateCharacteristic(Characteristic.CurrentRelativeHumidity, battery);
    } else {
      ctx.alert = nextLowAlert(ctx.alert ?? false, battery, this.threshold);
      this.service.updateCharacteristic(Characteristic.ContactSensorState, this.contactState());
    }
    this.service.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBattery(battery));
  }

  rename(name: string): void {
    this.accessory.context.name = name;
    this.accessory.displayName = name;
    this.service.updateCharacteristic(this.platform.api.hap.Characteristic.Name, name);
  }
}
