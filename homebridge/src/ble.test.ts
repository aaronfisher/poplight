import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Logging } from 'homebridge';
import type { Peripheral } from '@stoprocent/noble';
import type { Noble } from '@stoprocent/noble';
import { PoplightLink, tuneHciConnect } from './ble';
import { COMMAND_CHARACTERISTIC_UUID, SERVICE_UUID, STATUS_CHARACTERISTIC_UUID } from './protocol';

const log = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as Logging;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Just enough of a noble Peripheral for PoplightLink. */
class FakePeripheral extends EventEmitter {
  id = 'aabbccddeeff';
  state = 'disconnected';
  connects = 0;
  disconnects = 0;
  writes: Buffer[] = [];
  /** Number of upcoming connect attempts that should fail. */
  failConnects = 0;
  discoveries = 0;
  /** Writes made by ATT handle, as a resumed HCI connection does. */
  handleWrites: { handle: number; data: Buffer }[] = [];
  /** Make the light refuse the saved notification handle, as after a firmware change. */
  rejectHandles = false;
  /** The next this many connections come up but never answer, as a dead link does. */
  silentLinks = 0;
  /** What noble's HCI binding keeps privately after a discovery; `PoplightLink` reads it. */
  _noble = {
    _bindings: {
      _gatts: {
        [this.id]: {
          _characteristics: {
            [SERVICE_UUID]: {
              [COMMAND_CHARACTERISTIC_UUID]: { valueHandle: 0x11 },
              [STATUS_CHARACTERISTIC_UUID]: { valueHandle: 0x13 },
            },
          },
          _descriptors: { [SERVICE_UUID]: { [STATUS_CHARACTERISTIC_UUID]: { '2902': { handle: 0x14 } } } },
        },
      },
    },
  };
  private writeDone?: () => void;

  async connectAsync(): Promise<void> {
    this.connects += 1;
    if (this.failConnects > 0) {
      this.failConnects -= 1;
      this.state = 'error';
      throw new Error('Disconnected 62');
    }
    this.state = 'connected';
  }

  async writeHandleAsync(handle: number, data: Buffer): Promise<void> {
    if (this.silentLinks > 0) {
      this.silentLinks -= 1;
      return new Promise<void>(() => undefined);
    }
    if (this.rejectHandles) {
      throw new Error('Attribute Not Found');
    }
    this.handleWrites.push({ handle, data });
  }

  async discoverSomeServicesAndCharacteristicsAsync() {
    this.discoveries += 1;
    const command = {
      uuid: COMMAND_CHARACTERISTIC_UUID,
      properties: ['write', 'writeWithoutResponse'],
      // Like noble: one completion slot per characteristic. A write issued while another is
      // pending takes the slot over, and the earlier promise never settles.
      writeAsync: (data: Buffer) => {
        this.writes.push(data);
        return new Promise<void>((resolve) => {
          this.writeDone = resolve;
          setTimeout(() => this.writeDone?.(), 2);
        });
      },
    };
    const status = Object.assign(new EventEmitter(), {
      uuid: STATUS_CHARACTERISTIC_UUID,
      properties: ['notify'],
      subscribeAsync: async () => undefined,
      discoverDescriptorsAsync: async () => [{ uuid: '2902', writeValueAsync: async () => undefined }],
    });
    return { services: [], characteristics: [command, status] };
  }

  async disconnectAsync(): Promise<void> {
    this.disconnects += 1;
    this.state = 'disconnected';
    this.emit('disconnect', 'local');
  }

  cancelConnect(): void {
    this.state = 'disconnected';
  }
}

function makeLink(options: { persistent: boolean; idleMs?: number; hciSocket?: boolean; resumeTimeoutMs?: number }) {
  const peripheral = new FakePeripheral();
  const link = new PoplightLink(peripheral as unknown as Peripheral, log, 'test', {
    hciSocket: false,
    ...options,
  });
  return { peripheral, link };
}

test('on demand: connects for a command and disconnects when idle', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 40 });
  assert.equal(peripheral.connects, 0, 'nothing happens until a command is sent');

  await link.send({ type: 'power', on: true });
  assert.equal(peripheral.connects, 1);
  assert.equal(peripheral.writes.length, 1);
  assert.equal(link.connected, true);

  await wait(120);
  assert.equal(peripheral.disconnects, 1, 'idle link is released');
  assert.equal(link.connected, false);

  await link.send({ type: 'power', on: false });
  assert.equal(peripheral.connects, 2, 'next command reconnects');
  assert.equal(peripheral.writes.length, 2);
  await link.close();
});

test('on demand: commands in quick succession share one connection and extend the idle window', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 80 });
  await Promise.all([link.send({ type: 'power', on: true }), link.send({ type: 'brightness', value: 50 })]);
  assert.equal(peripheral.connects, 1);
  assert.equal(peripheral.writes.length, 2);

  await wait(50);
  await link.send({ type: 'brightness', value: 60 });
  await wait(50);
  assert.equal(peripheral.disconnects, 0, 'still inside the window restarted by the last command');
  await wait(100);
  assert.equal(peripheral.disconnects, 1);
  await link.close();
});

test('overlapping commands all complete (noble keeps one completion slot per characteristic)', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 40 });
  // What the accessory does: a battery query fired from the 'connected' event, on top of the
  // command that caused the connection.
  let query: Promise<void> | undefined;
  link.on('connected', () => {
    query = link.send({ type: 'queryStatus' }, { holdMs: 10, retry: false });
  });
  await Promise.all([link.send({ type: 'power', on: true }), link.send({ type: 'brightness', value: 40 })]);
  await query;
  assert.equal(peripheral.writes.length, 3);
  await wait(120);
  assert.equal(peripheral.disconnects, 1, 'nothing left in flight, so the idle link is released');
  await link.close();
});

test('on demand: a shorter hold does not cut an existing idle window short', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 150 });
  await link.send({ type: 'power', on: true });
  await link.send({ type: 'queryStatus' }, { holdMs: 10 });
  await wait(60);
  assert.equal(peripheral.disconnects, 0);
  await link.close();
});

test('on demand: retries a failed connection while a command is waiting', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 40 });
  peripheral.failConnects = 1;
  await link.send({ type: 'power', on: true });
  assert.equal(peripheral.connects, 2);
  assert.equal(peripheral.writes.length, 1);
  await link.close();
});

test('on demand: retry off fails after a single attempt', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 40 });
  peripheral.failConnects = 1;
  await assert.rejects(link.send({ type: 'queryStatus' }, { retry: false }), /Disconnected 62/);
  assert.equal(peripheral.connects, 1);
  await link.close();
});

test('on demand: a dropped link stays down until the next command', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 5_000 });
  await link.send({ type: 'power', on: true });
  peripheral.state = 'disconnected';
  peripheral.emit('disconnect', '8');
  assert.equal(link.connected, false);
  await wait(50);
  assert.equal(peripheral.connects, 1, 'no background reconnect');
  await link.send({ type: 'power', on: false });
  assert.equal(peripheral.connects, 2);
  await link.close();
});

test('a connection that completes after its attempt failed is dropped when nobody is waiting', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 40 });
  peripheral.failConnects = 1;
  await assert.rejects(link.send({ type: 'queryStatus' }, { retry: false }));
  // The kernel finishes the connection on its own; noble marks the peripheral connected.
  peripheral.state = 'connected';
  peripheral.emit('connect');
  await wait(10);
  assert.equal(peripheral.disconnects, 1);
  assert.equal(peripheral.state, 'disconnected');
  await link.close();
});

test('a link noble already holds is adopted instead of failing with "already connected"', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 40 });
  peripheral.state = 'connected';
  await link.send({ type: 'power', on: true });
  assert.equal(peripheral.connects, 0, 'no second connection request');
  assert.equal(peripheral.writes.length, 1);
  await link.close();
});

test('persistent: stays connected when idle', async () => {
  const { peripheral, link } = makeLink({ persistent: true, idleMs: 20 });
  await link.send({ type: 'power', on: true });
  await wait(80);
  assert.equal(peripheral.disconnects, 0);
  assert.equal(link.connected, true);
  await link.close();
});

test('an HCI link discovers once, then reconnects with the handles it learned', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 20, hciSocket: true });
  const statuses: string[] = [];
  link.on('status', (data: Buffer) => statuses.push(data.toString('hex')));

  await link.send({ type: 'power', on: true });
  assert.equal(peripheral.discoveries, 1);
  assert.equal(peripheral.handleWrites.length, 0, 'the first connection goes through the characteristic');
  await wait(60);
  assert.equal(link.connected, false);

  await link.send({ type: 'power', on: false });
  assert.equal(peripheral.discoveries, 1, 'no second discovery');
  assert.deepEqual(
    peripheral.handleWrites.map((w) => [w.handle, w.data.toString('hex')]),
    [
      [0x14, '0100'], // notifications on
      [0x11, '010100'], // the command, to FFB1
    ],
  );

  peripheral.emit('handleNotify', 0x13, Buffer.from('010950', 'hex'));
  peripheral.emit('handleNotify', 0x22, Buffer.from('ffff', 'hex')); // some other characteristic
  assert.deepEqual(statuses, ['010950']);
  await link.close();
});

test('handles the light no longer accepts are dropped and discovery runs again', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 20, hciSocket: true });
  await link.send({ type: 'power', on: true });
  await wait(60);

  peripheral.rejectHandles = true;
  await link.send({ type: 'power', on: false });
  assert.equal(peripheral.discoveries, 2);
  assert.equal(peripheral.writes.length, 2, 'both commands went through the characteristic');
  assert.equal(peripheral.connects, 2, 'the fallback reused the connection it already had');
  await link.close();
});

test('without the HCI binding every connection discovers', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 20 });
  await link.send({ type: 'power', on: true });
  await wait(60);
  await link.send({ type: 'power', on: false });
  assert.equal(peripheral.discoveries, 2);
  assert.equal(peripheral.handleWrites.length, 0);
  await link.close();
});

test('tuneHciConnect connects without a controller reset, on the 1M PHY only', () => {
  const calls: string[] = [];
  const hci = {
    _supportsCodedPhy: true,
    reset() {
      calls.push('reset');
    },
    createLeConn(this: { reset: () => void }) {
      this.reset(); // what noble does when no other link is up
    },
    createLeConnAfterReset(this: { _supportsCodedPhy: boolean }, address: string) {
      calls.push(`connect ${address} coded=${this._supportsCodedPhy}`);
    },
  };
  const noble = { _bindings: { _hci: hci } } as unknown as Noble;

  assert.equal(tuneHciConnect(noble), true);
  assert.equal(tuneHciConnect(noble), true, 'applying it twice is harmless');
  (hci.createLeConn as (...args: unknown[]) => void).call(hci, 'd7:be:85:c6:5f:57', 'random', {}, true, {});
  assert.deepEqual(calls, ['connect d7:be:85:c6:5f:57 coded=false']);
  assert.equal(hci._supportsCodedPhy, true, 'the controller capability is left as it was');
});

test('tuneHciConnect leaves an unfamiliar noble alone', () => {
  assert.equal(tuneHciConnect({ _bindings: { _hci: null } } as unknown as Noble), false);
  assert.equal(tuneHciConnect({} as unknown as Noble), false);
});

test('a link that comes up silent is replaced instead of waited on', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 20, hciSocket: true, resumeTimeoutMs: 30 });
  await link.send({ type: 'power', on: true });
  await wait(60);

  peripheral.silentLinks = 1;
  const started = Date.now();
  await link.send({ type: 'power', on: false });
  assert.ok(Date.now() - started < 2_000, 'the command did not sit out a discovery timeout');
  assert.equal(peripheral.connects, 3, 'first, silent, replacement');
  assert.equal(peripheral.discoveries, 1, 'one silent link is not a reason to forget the handles');
  assert.equal(peripheral.handleWrites.at(-1)?.data.toString('hex'), '010100');
  await link.close();
});

test('two silent links in a row and the handles are learned again', async () => {
  const { peripheral, link } = makeLink({ persistent: false, idleMs: 20, hciSocket: true, resumeTimeoutMs: 30 });
  await link.send({ type: 'power', on: true });
  await wait(60);

  peripheral.silentLinks = 2;
  await link.send({ type: 'power', on: false });
  assert.equal(peripheral.connects, 4);
  assert.equal(peripheral.discoveries, 2);
  assert.equal(peripheral.writes.length, 2, 'the command went out through the rediscovered characteristic');
  await link.close();
});
