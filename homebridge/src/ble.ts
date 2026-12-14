import { EventEmitter } from 'node:events';
import type { Logging } from 'homebridge';
import { withBindings } from '@stoprocent/noble';
import type { Characteristic, Noble, Peripheral } from '@stoprocent/noble';
import {
  COMMAND_CHARACTERISTIC_UUID,
  SERVICE_UUID,
  STATUS_CHARACTERISTIC_UUID,
  encode,
  isPoplightName,
  wantsResponse,
  type Command,
} from './protocol';

export type BindingName = 'default' | 'hci' | 'dbus' | 'mac' | 'win';

const CONNECT_TIMEOUT_MS = 20_000;
const DISCOVER_TIMEOUT_MS = 8_000;
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const DISCONNECT_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 5_000;
const SCAN_START_TIMEOUT_MS = 10_000;
const SCAN_DEBOUNCE_MS = 1_000;
/** Spacing between retries when the controller refuses to start scanning. */
const SCAN_RETRY_MS = 10_000;
/** Minimum spacing between connection attempts triggered by hearing a light advertise. */
const REHEARD_MIN_INTERVAL_MS = 5_000;
/** On-demand links: how long to keep retrying a connection while a command is waiting. */
const ON_DEMAND_DEADLINE_MS = 30_000;
const DEFAULT_IDLE_MS = 30_000;
/**
 * How long a reconnection waits for the light to accept the saved notification handle. The
 * answer normally arrives within 0.2 s.
 */
const RESUME_TIMEOUT_MS = 2_000;
/** Unanswered reconnections in a row after which the saved handles are no longer trusted. */
const RESUME_MISSES_BEFORE_REDISCOVERY = 2;
const CCCD_UUID = '2902';
const NOTIFY_ON = Buffer.from([0x01, 0x00]);

/**
 * True when noble talks to the controller directly over a Linux HCI socket. In that mode the
 * light's notification setup needs special handling (see `PoplightLink.enableNotifications`).
 */
export function usesHciSocket(bindings: BindingName): boolean {
  return bindings === 'hci' || (bindings === 'default' && process.platform === 'linux');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A Bluetooth controller establishes one LE connection at a time. Two lights discovered in the
 * same scan burst would otherwise race each other (the HCI binding then fails one with
 * "Unknown Connection Identifier" and the other with "Connection Failed to be Established"), so
 * connection attempts from all links go through this queue. It also means at most one
 * LE Create Connection is ever pending, which is what makes cancelling one safe.
 */
let connectQueue: Promise<unknown> = Promise.resolve();
let connectsPending = 0;
/** Called when the last queued connection attempt settles; the scanner uses it to resume scanning. */
let onConnectQueueIdle: (() => void) | undefined;
function serializedConnect<T>(task: () => Promise<T>): Promise<T> {
  connectsPending += 1;
  const run = connectQueue.then(task, task);
  connectQueue = run.catch(() => undefined).then(() => {
    connectsPending -= 1;
    if (connectsPending === 0) {
      onConnectQueueIdle?.();
    }
  });
  return run;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(`${what} timed out after ${ms / 1000}s`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** The parts of noble's HCI layer that `tuneHciConnect` touches. Private to noble 2.x. */
interface NobleHci {
  createLeConn: (address: string, addressType: string, parameters?: object, reset?: boolean, token?: unknown) => void;
  createLeConnAfterReset: (address: string, addressType: string, parameters?: object, token?: unknown) => void;
  _supportsCodedPhy?: boolean;
}
const tunedHci = new WeakSet<object>();

/**
 * Make noble's HCI binding open a connection the way an on-demand link needs it to.
 *
 * Out of the box, a connection made while no other link is up costs two things:
 *
 * - noble sends HCI_Reset first. With a link per command that is a controller reset per
 *   command. A Realtek RTL8761B dongle sooner or later stops answering after one, which on
 *   Linux surfaces as the kernel's "command tx timeout", a USB reset and a new hciN index.
 * - On a controller with LE Coded PHY, noble uses the long form of LE Extended Create
 *   Connection. noble's raw HCI socket intercepts that form and first asks the kernel to
 *   connect through an L2CAP socket, blocking the process for two seconds before it gives up
 *   and sends the command itself. (Without bluetoothd the kernel never completes it.)
 *
 * The lights are LE 1M only, so initiating on 1M alone loses nothing, uses the short command
 * form that is not intercepted, and leaves the radio listening on the lights' PHY full time.
 *
 * Returns false, changing nothing, if noble's internals are not the shape this expects.
 */
export function tuneHciConnect(noble: Noble): boolean {
  const hci = (noble as unknown as { _bindings?: { _hci?: NobleHci | null } })._bindings?._hci;
  if (!hci || typeof hci.createLeConn !== 'function' || typeof hci.createLeConnAfterReset !== 'function') {
    return false;
  }
  if (tunedHci.has(hci)) {
    return true;
  }
  tunedHci.add(hci);
  hci.createLeConn = function (this: NobleHci, address, addressType, parameters = {}, _reset, token) {
    const coded = this._supportsCodedPhy;
    this._supportsCodedPhy = false;
    try {
      this.createLeConnAfterReset(address, addressType, parameters, token);
    } finally {
      this._supportsCodedPhy = coded;
    }
  };
  return true;
}

/**
 * Thin wrapper around noble: powers on, scans, and reports every Poplight advertisement.
 *
 * Every advertisement is emitted, not just the first per light: the platform decides whether a
 * report is a new light or a known one coming back after a power cycle.
 */
export class PoplightScanner extends EventEmitter {
  private started = false;
  private scanTimer?: NodeJS.Timeout;
  private scanFailures = 0;
  private tuneWarned = false;
  private readonly noble: Noble;
  /** Pass to `PoplightLink` so it enables notifications in a way this binding can handle. */
  readonly hciSocket: boolean;

  constructor(
    private readonly log: Logging,
    bindings: BindingName = 'default',
  ) {
    super();
    this.noble = withBindings(bindings as 'default');
    this.hciSocket = usesHciSocket(bindings);
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    const noble = this.noble;
    noble.on('discover', (peripheral: Peripheral) => {
      const name = peripheral.advertisement?.localName;
      if (!isPoplightName(name)) {
        return;
      }
      this.emit('poplight', peripheral);
    });
    noble.on('stateChange', (state: string) => {
      this.log.debug(`Bluetooth state: ${state}`);
      this.tuneConnect(); // noble builds a new HCI layer when the adapter comes back
      if (state === 'poweredOn') {
        void this.scan();
      }
    });
    // The HCI binding turns scanning off to establish a connection and never turns it back on,
    // so a second light would stay undiscovered. Resume once all pending attempts have settled.
    onConnectQueueIdle = () => this.ensureScanning();
    this.log.info('Waiting for Bluetooth…');
    try {
      await noble.waitForPoweredOnAsync();
    } catch (error) {
      // The adapter may come up later (rfkill, a slow USB dongle, a failed reset). noble does
      // not always emit stateChange for that, so poll the state until it does.
      this.log.warn(`Bluetooth not ready: ${errorMessage(error)}. Will keep checking.`);
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (noble.state === 'poweredOn') {
            clearInterval(timer);
            resolve();
          }
        }, 5_000);
      });
      this.log.info('Bluetooth is up');
    }
    this.tuneConnect();
    await this.scan();
  }

  private tuneConnect(): void {
    if (this.hciSocket && !tuneHciConnect(this.noble) && !this.tuneWarned) {
      this.tuneWarned = true;
      this.log.warn('This version of noble is not one the plugin knows; connections may take 2s longer.');
    }
  }

  /** (Re)start scanning. */
  async scan(): Promise<void> {
    try {
      // A previous process may have left the adapter scanning; the HCI binding then fails to
      // set scan parameters with EIO. Clearing first makes start reliable on Linux.
      // noble resolves these only when the controller confirms; while it is busy connecting
      // the confirmation may never come, so bound the waits and let the next request try again.
      await withTimeout(this.noble.stopScanningAsync(), SCAN_START_TIMEOUT_MS, 'scan stop').catch(() => undefined);
      // allowDuplicates: the name only travels in the scan response. With duplicates filtered,
      // noble reports a peripheral once, and if that report happened to be built from two bare
      // ADV_IND packets (scan response lost) the light stays nameless and invisible for the rest
      // of the session. Every report is cheap to filter, so take them all; this is also what
      // lets a known light be heard again after a power cycle.
      await withTimeout(this.noble.startScanningAsync([], true), SCAN_START_TIMEOUT_MS, 'scan start');
      this.scanFailures = 0;
      this.log.debug('Scanning for POP_Light');
    } catch (error) {
      // Seen on Linux when the kernel has an extended scan of its own running (legacy scan
      // commands are then disallowed) or the controller is wedged. Nothing else would ever
      // start scanning again, so keep trying; the service's adapter reset on restart clears it.
      this.scanFailures += 1;
      this.log.warn(`Scan failed: ${errorMessage(error)}. Retrying in ${SCAN_RETRY_MS / 1000}s`);
      if (this.scanFailures === 3 && this.hciSocket) {
        this.log.warn('Scanning keeps failing. If this persists, restart Homebridge so the adapter is reset.');
      }
      this.ensureScanning(SCAN_RETRY_MS);
    }
  }

  /**
   * Ask for scanning to be running shortly. noble stops scanning whenever it connects to a
   * peripheral and never resumes on its own, so this is called after every connection event.
   * Calls within a second are coalesced; a pending request is never delayed further.
   */
  ensureScanning(delayMs: number = SCAN_DEBOUNCE_MS): void {
    if (!this.started || this.scanTimer) {
      return;
    }
    this.scanTimer = setTimeout(() => {
      this.scanTimer = undefined;
      void this.scan();
    }, delayMs);
  }
}

/** Where FFB1, FFB2 and FFB2's notification switch sit in one light's attribute table. */
interface LightHandles {
  command: number;
  status: number;
  cccd: number;
  commandWithoutResponse: boolean;
}

/**
 * The handles noble found during a discovery. noble keeps them to itself (they are private to
 * its HCI binding), so this returns undefined if they are not where noble 2.x puts them; the
 * link then simply discovers on every connection.
 */
function learnHandles(p: Peripheral, commandWithoutResponse: boolean): LightHandles | undefined {
  interface Gatt {
    _characteristics?: Record<string, Record<string, { valueHandle?: number } | undefined> | undefined>;
    _descriptors?: Record<string, Record<string, Record<string, { handle?: number } | undefined> | undefined> | undefined>;
  }
  try {
    const gatt = (p as unknown as { _noble?: { _bindings?: { _gatts?: Record<string, Gatt | undefined> } } })._noble
      ?._bindings?._gatts?.[p.id];
    const command = gatt?._characteristics?.[SERVICE_UUID]?.[COMMAND_CHARACTERISTIC_UUID]?.valueHandle;
    const status = gatt?._characteristics?.[SERVICE_UUID]?.[STATUS_CHARACTERISTIC_UUID]?.valueHandle;
    const cccd = gatt?._descriptors?.[SERVICE_UUID]?.[STATUS_CHARACTERISTIC_UUID]?.[CCCD_UUID]?.handle;
    const valid = (h: number | undefined): h is number => Number.isInteger(h) && (h as number) > 0;
    if (valid(command) && valid(status) && valid(cccd)) {
      return { command, status, cccd, commandWithoutResponse };
    }
  } catch {
    // fall through
  }
  return undefined;
}

export interface LinkEvents {
  connected: () => void;
  disconnected: (reason?: string) => void;
  connectFailed: (error: Error) => void;
  status: (data: Buffer) => void;
}

export interface LinkOptions {
  /** See `usesHciSocket`. Defaults to what the platform's default binding uses. */
  hciSocket?: boolean;
  /**
   * true (default): hold the connection and reconnect whenever it drops.
   * false: on demand. Connect when a command needs it and disconnect after `idleMs` without one.
   * The light asks for a 15 ms connection interval with no latency, so a held connection wakes
   * its radio about 67 times a second and drains the battery even while the lamp is off.
   */
  persistent?: boolean;
  /** On-demand only: how long the connection is kept after the last command. */
  idleMs?: number;
  /** How long a reconnection waits for the light to answer on its saved handles. For tests. */
  resumeTimeoutMs?: number;
}

export interface SendOptions {
  /** On-demand only: keep the connection at least this long after the command (default `idleMs`). */
  holdMs?: number;
  /** On-demand only: retry the connection until the deadline (default) or try just once. */
  retry?: boolean;
}

/**
 * One light's connection: discovers FFB1/FFB2 and writes commands. A persistent link reconnects
 * when dropped; an on-demand link connects for a command and lets go when idle.
 *
 * On the HCI binding the first connection discovers the attribute table and later ones reuse
 * its handles: a reconnection is then the link itself plus one write to turn notifications on,
 * instead of that plus eight discovery round trips (about half a second with this light).
 */
export class PoplightLink extends EventEmitter {
  /** Writes to FFB1 on the current connection; undefined while there is none. */
  private writer?: (data: Buffer, withoutResponse: boolean) => Promise<void>;
  private commandWithoutResponse = false;
  /** From the first discovery; see `resume`. */
  private handles?: LightHandles;
  private resumeMisses = 0;
  private readonly resumeTimeoutMs: number;
  /** The by-handle notification listener of a resumed connection. */
  private notifyListener?: { peripheral: Peripheral; listener: (handle: number, data: Buffer) => void };
  private connecting?: Promise<void>;
  private reconnectTimer?: NodeJS.Timeout;
  private attempts = 0;
  private lastAttemptAt = 0;
  private closed = false;
  public connected = false;
  private readonly hciSocket: boolean;
  private readonly persistent: boolean;
  private readonly idleMs: number;
  private idleTimer?: NodeJS.Timeout;
  private idleDeadline = 0;
  /** Commands between "started" and "written"; the idle timer never fires under one. */
  private inFlight = 0;
  private ensuring?: Promise<void>;
  private releasing?: Promise<void>;
  /** Tail of the write queue; see `send`. */
  private writeChain: Promise<unknown> = Promise.resolve();
  /** Peripheral instances that already carry the stray-connection listener. */
  private readonly watched = new WeakSet<Peripheral>();

  constructor(
    public peripheral: Peripheral,
    private readonly log: Logging,
    private readonly label: string,
    options: LinkOptions = {},
  ) {
    super();
    this.hciSocket = options.hciSocket ?? usesHciSocket('default');
    this.persistent = options.persistent ?? true;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.resumeTimeoutMs = options.resumeTimeoutMs ?? RESUME_TIMEOUT_MS;
  }

  /**
   * The light was heard advertising again (noble may hand out a new peripheral instance).
   * If the link is waiting out its reconnect backoff, connect now instead; returns true when
   * it did. Lights advertise several times a second, so attempts triggered this way are spaced
   * at least `REHEARD_MIN_INTERVAL_MS` apart.
   */
  replacePeripheral(peripheral: Peripheral): boolean {
    if (this.connected || this.closed) {
      return false;
    }
    const previous = this.peripheral;
    this.peripheral = peripheral;
    if (this.connecting) {
      // An attempt is in flight. If it is aimed at a stale instance of this light, cancel it so
      // the controller stops waiting for a device that is gone; doConnect's catch reschedules
      // and the next advertisement (or the backoff timer) connects to the new instance.
      if (previous !== peripheral && previous.state === 'connecting') {
        previous.cancelConnect();
      }
      return false;
    }
    if (!this.persistent) {
      return false; // the next command connects to the new instance
    }
    if (!this.reconnectTimer || Date.now() - this.lastAttemptAt < REHEARD_MIN_INTERVAL_MS) {
      return false;
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.attempts = 0;
    void this.connect().catch(() => undefined);
    return true;
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.doConnect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    // Read the peripheral once the queue reaches us: it may have been replaced while waiting.
    let p = this.peripheral;
    try {
      await serializedConnect(async () => {
        if (this.closed) {
          throw new Error('link closed');
        }
        if (this.releasing) {
          await this.releasing; // an idle disconnect is still completing
        }
        p = this.peripheral;
        this.lastAttemptAt = Date.now();
        this.watchForStrayConnection(p);
        if (p.state === 'connected') {
          // A link from an attempt that was reported as failed but completed afterwards.
          this.log.debug(`${this.label}: adopting an existing link`);
        } else {
          this.log.debug(`${this.label}: connecting (attempt ${this.attempts + 1})`);
          await withTimeout(p.connectAsync(), CONNECT_TIMEOUT_MS, 'connect');
        }
      });
      // The queue only has to cover establishing the link. Setting this one up can overlap with
      // the next light's connection, which matters when a scene switches both at once.
      if (!(await this.resume(p))) {
        await this.discover(p);
      }
      p.removeAllListeners('disconnect');
      p.once('disconnect', (reason?: string) => this.handleDisconnect(reason));
      this.connected = true;
      this.attempts = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      this.log.info(`${this.label}: connected`);
      this.emit('connected');
    } catch (error) {
      this.attempts += 1;
      this.connected = false;
      this.log.warn(`${this.label}: connect failed: ${errorMessage(error)}`);
      await this.abandonAttempt(p);
      this.scheduleReconnect();
      this.emit('connectFailed', error);
      throw error;
    }
  }

  /**
   * Set up a new connection from the handles an earlier discovery found. Returns false when
   * there are none, or the light refuses them, and discovery has to run instead.
   *
   * No answer at all is different, and throws. Either the link came up but carries nothing
   * (seen a few times a day on Linux: a discovery on such a link gets no answer either, and
   * used to hold a command for 20 s), or the handles are wrong, which noble also reports as
   * silence. A new connection is the quick way out of the first; after two silences in a row
   * the handles are dropped, which covers the second.
   */
  private async resume(p: Peripheral): Promise<boolean> {
    const handles = this.handles;
    if (!handles) {
      return false;
    }
    try {
      // Also the check that the attribute table is still the one that was learned: only the
      // notification descriptor answers this write with a Write Response.
      await withTimeout(p.writeHandleAsync(handles.cccd, NOTIFY_ON, false), this.resumeTimeoutMs, 'notification setup');
    } catch (error) {
      if (error instanceof TimeoutError) {
        this.resumeMisses += 1;
        if (this.resumeMisses >= RESUME_MISSES_BEFORE_REDISCOVERY) {
          this.handles = undefined;
          this.resumeMisses = 0;
        }
        throw new Error('the light did not answer on the new link');
      }
      this.log.debug(`${this.label}: saved handles not accepted (${errorMessage(error)}), discovering again`);
      this.handles = undefined;
      return false;
    }
    this.resumeMisses = 0;
    this.unlisten();
    const listener = (handle: number, data: Buffer) => {
      if (handle === handles.status) {
        this.emit('status', data);
      }
    };
    p.on('handleNotify', listener);
    this.notifyListener = { peripheral: p, listener };
    this.commandWithoutResponse = handles.commandWithoutResponse;
    this.writer = (data, withoutResponse) => p.writeHandleAsync(handles.command, data, withoutResponse);
    this.log.debug(`${this.label}: link up, reusing handles`);
    return true;
  }

  private async discover(p: Peripheral): Promise<void> {
    this.log.debug(`${this.label}: link up, discovering FFB0`);
    const { characteristics } = await withTimeout(
      p.discoverSomeServicesAndCharacteristicsAsync(
        [SERVICE_UUID],
        [COMMAND_CHARACTERISTIC_UUID, STATUS_CHARACTERISTIC_UUID],
      ),
      DISCOVER_TIMEOUT_MS,
      'service discovery',
    );
    const command = characteristics.find((c) => c.uuid === COMMAND_CHARACTERISTIC_UUID);
    const status = characteristics.find((c) => c.uuid === STATUS_CHARACTERISTIC_UUID);
    if (!command) {
      throw new Error('FFB1 characteristic not found');
    }
    this.unlisten();
    if (status) {
      status.removeAllListeners('data');
      status.on('data', (data: Buffer) => this.emit('status', data));
      this.log.debug(`${this.label}: enabling FFB2 notifications`);
      await withTimeout(this.enableNotifications(status), SUBSCRIBE_TIMEOUT_MS, 'notification setup');
    }
    this.commandWithoutResponse = command.properties.includes('writeWithoutResponse');
    this.writer = (data, withoutResponse) => command.writeAsync(data, withoutResponse);
    this.handles = this.hciSocket && status ? learnHandles(p, this.commandWithoutResponse) : undefined;
  }

  private unlisten(): void {
    if (this.notifyListener) {
      this.notifyListener.peripheral.removeListener('handleNotify', this.notifyListener.listener);
      this.notifyListener = undefined;
    }
  }

  /**
   * On Linux the kernel sometimes cancels noble's connection request and then completes the
   * connection itself. noble reports the attempt as failed, and a moment later the peripheral
   * turns up connected with nobody using it. Left alone, that link would hold the light's radio
   * awake until the next command or poll, so drop it as soon as it appears.
   */
  private watchForStrayConnection(p: Peripheral): void {
    if (this.watched.has(p)) {
      return;
    }
    this.watched.add(p);
    p.on('connect', (error?: unknown) => {
      if (error || this.connected || this.connecting || this.closed || p !== this.peripheral) {
        return;
      }
      this.log.debug(`${this.label}: dropping a connection that completed after its attempt failed`);
      void withTimeout(p.disconnectAsync(), DISCONNECT_TIMEOUT_MS, 'disconnect').catch(() => undefined);
    });
  }

  /**
   * Tear down whatever the failed attempt left behind, without ever blocking.
   *
   * If the link never came up, the controller still has an LE Create Connection pending for
   * a light that is not there (the spec gives it no timeout). It has to be cancelled: a
   * disconnect has no handle to act on, noble writes one for handle 0, the controller rejects
   * it, and the disconnect promise never settles, which used to freeze this link for good
   * whenever a light lost power. Cancelling also lets noble move on to the next queued
   * connection and frees the radio to scan again.
   */
  private async abandonAttempt(p: Peripheral): Promise<void> {
    if (p.state === 'connecting') {
      p.cancelConnect();
      return;
    }
    if (p.state === 'connected' || p.state === 'disconnecting') {
      try {
        await withTimeout(p.disconnectAsync(), DISCONNECT_TIMEOUT_MS, 'disconnect');
      } catch (error) {
        this.log.debug(`${this.label}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Turn on FFB2 notifications.
   *
   * noble's HCI binding implements `subscribe` by locating the Client Characteristic
   * Configuration descriptor with an ATT Read By Type request. The Poplight answers that request
   * with a malformed response (it reports the descriptor handle with a zero-length value), which
   * makes noble throw or hang. Discovering the descriptor with Find Information and writing
   * 0x0001 to it directly sidesteps the broken request. CoreBluetooth and BlueZ refuse direct
   * writes to that descriptor and handle the quirk themselves, so those bindings keep using
   * `subscribe`.
   */
  private async enableNotifications(characteristic: Characteristic): Promise<void> {
    if (this.hciSocket) {
      const descriptors = await characteristic.discoverDescriptorsAsync();
      const cccd = descriptors.find((d) => d.uuid === CCCD_UUID);
      if (cccd) {
        await cccd.writeValueAsync(NOTIFY_ON);
        return;
      }
      this.log.debug(`${this.label}: no CCCD found, falling back to subscribe`);
    }
    await characteristic.subscribeAsync();
  }

  private handleDisconnect(reason?: string): void {
    const idle = this.releasing !== undefined;
    this.connected = false;
    this.writer = undefined;
    this.clearIdleTimer();
    this.log.info(`${this.label}: disconnected${idle ? ' (idle)' : reason ? ` (${reason})` : ''}`);
    this.emit('disconnected', idle ? 'idle' : reason);
    this.scheduleReconnect();
  }

  /** Persistent links only; an on-demand link reconnects when the next command arrives. */
  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer || !this.persistent) {
      return;
    }
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(this.attempts, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch(() => undefined);
    }, delay);
  }

  async send(command: Command, options: SendOptions = {}): Promise<void> {
    const data = encode(command);
    if (!data) {
      throw new Error('command not supported by the light');
    }
    this.inFlight += 1;
    try {
      if (!this.connected) {
        await this.ensureConnected(options.retry ?? true);
      }
      // One write at a time. noble completes a write through a single callback slot per
      // characteristic (or per handle), so a second write issued before the first finishes
      // takes the slot over and the first promise never settles. Both bytes reach the light,
      // but the caller hangs, and with it the idle timer of an on-demand link. The timeout
      // covers a lost response.
      const write = this.writeChain.then(() => {
        const writer = this.writer;
        if (!writer) {
          throw new Error('not connected');
        }
        const withoutResponse = !wantsResponse(command) && this.commandWithoutResponse;
        this.log.debug(`${this.label}: write ${data.toString('hex')}${withoutResponse ? '' : ' (with response)'}`);
        return withTimeout(writer(data, withoutResponse), WRITE_TIMEOUT_MS, 'write');
      });
      this.writeChain = write.catch(() => undefined);
      await write;
    } finally {
      this.inFlight -= 1;
      this.touch(options.holdMs ?? this.idleMs);
    }
  }

  /**
   * Connect for a waiting command. A persistent link has its own reconnect loop, so one attempt
   * is enough there. An on-demand link has none: the first attempt often fails on Linux (the
   * kernel contends for the raw HCI socket), so keep trying for a while before giving up.
   * Concurrent commands share one loop.
   */
  private ensureConnected(retry: boolean): Promise<void> {
    if (this.persistent || !retry) {
      return this.connect();
    }
    if (!this.ensuring) {
      this.ensuring = (async () => {
        const deadline = Date.now() + ON_DEMAND_DEADLINE_MS;
        let delay = 500;
        for (;;) {
          try {
            await this.connect();
            return;
          } catch (error) {
            if (this.closed || Date.now() + delay >= deadline) {
              throw error;
            }
            await sleep(delay);
            delay = Math.min(delay * 2, 4_000);
          }
        }
      })().finally(() => {
        this.ensuring = undefined;
      });
    }
    return this.ensuring;
  }

  /** On-demand links: keep the connection for at least `holdMs` more, then let it go. */
  private touch(holdMs: number): void {
    if (this.persistent || this.closed) {
      return;
    }
    this.idleDeadline = Math.max(this.idleDeadline, Date.now() + holdMs);
    this.armIdleTimer();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight > 0 || this.connecting) {
        this.idleDeadline = Date.now() + 1_000;
        this.armIdleTimer();
        return;
      }
      void this.release();
    }, Math.max(0, this.idleDeadline - Date.now()));
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** Idle disconnect. A command arriving meanwhile waits for it to finish, then reconnects. */
  private async release(): Promise<void> {
    if (!this.connected || this.releasing) {
      return;
    }
    const p = this.peripheral;
    // Commands from here on must take the connect path, not write to a link that is going away.
    this.connected = false;
    this.writer = undefined;
    this.log.debug(`${this.label}: idle, disconnecting`);
    this.releasing = withTimeout(p.disconnectAsync(), DISCONNECT_TIMEOUT_MS, 'disconnect')
      .catch((error) => {
        // noble never confirmed, so handleDisconnect did not run; do its bookkeeping here.
        this.log.debug(`${this.label}: ${errorMessage(error)}`);
        p.removeAllListeners('disconnect');
        this.emit('disconnected', 'idle');
      })
      .then(() => {
        this.releasing = undefined;
      });
    await this.releasing;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.peripheral.state === 'connecting') {
      this.peripheral.cancelConnect();
      return;
    }
    await withTimeout(this.peripheral.disconnectAsync(), DISCONNECT_TIMEOUT_MS, 'disconnect').catch(() => undefined);
  }
}
