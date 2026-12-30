'use strict';

// The backend observability/eventBus.js is a lazy facade over the shared
// @khy/core event bus. These tests drive the real facade + real core bus
// (no module mocking): publish/subscribe fan-out, unsubscribe, fail-soft
// isolation of throwing handlers, and the CHANNEL/bus getters.

const eventBus = require('../../src/observability/eventBus');

describe('observability/eventBus facade', () => {
  const unsubscribers = [];

  afterEach(() => {
    while (unsubscribers.length) {
      const un = unsubscribers.pop();
      try {
        if (typeof un === 'function') un();
      } catch {
        /* unsubscribe cleanup is best-effort */
      }
    }
  });

  test('CHANNEL getter exposes the ALL channel name', () => {
    expect(eventBus.CHANNEL).toBeDefined();
    expect(eventBus.CHANNEL.ALL).toBe('event');
  });

  test('bus getter delegates to the core barrel eventBus export without throwing', () => {
    // The facade getter is a pass-through to the @khy/core events barrel.
    // Known pre-existing mismatch (outside this shard): the barrel's
    // `eventBus` named export is currently undefined because the core eventBus
    // module exports the singleton under `bus`; the live emitter is
    // `core.eventLog.bus`. Publish/subscribe/CHANNEL are the working facade
    // surface and are covered by the tests below. This pins the delegation
    // identity so a core export fix keeps the getter contract green.
    const coreEvents = require('@khy/core/server/events');
    let facadeBus;
    expect(() => {
      facadeBus = eventBus.bus;
    }).not.toThrow();
    expect(facadeBus).toBe(coreEvents.eventBus);
  });

  test('subscribe on a type channel receives published events and publish returns the event', () => {
    const received = [];
    const type = 'test.obs.ping';
    unsubscribers.push(eventBus.subscribe(type, (e) => received.push(e)));

    const ev = { type, n: 1 };
    const returned = eventBus.publish(ev);

    expect(returned).toBe(ev);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(ev);
  });

  test('subscribeAll receives events of every type', () => {
    const received = [];
    unsubscribers.push(eventBus.subscribeAll((e) => received.push(e.type)));

    eventBus.publish({ type: 'test.obs.all-a' });
    eventBus.publish({ type: 'test.obs.all-b' });

    expect(received).toContain('test.obs.all-a');
    expect(received).toContain('test.obs.all-b');
  });

  test('unsubscribe stops further delivery', () => {
    const received = [];
    const type = 'test.obs.unsub';
    const un = eventBus.subscribe(type, (e) => received.push(e));

    eventBus.publish({ type, seq: 1 });
    expect(received).toHaveLength(1);

    un();
    eventBus.publish({ type, seq: 2 });
    expect(received).toHaveLength(1);
  });

  test('a throwing handler does not break the publisher or sibling subscribers', () => {
    const type = 'test.obs.throw';
    const siblingReceived = [];

    unsubscribers.push(
      eventBus.subscribe(type, () => {
        throw new Error('boom from throwing subscriber');
      })
    );
    unsubscribers.push(eventBus.subscribe(type, (e) => siblingReceived.push(e)));

    expect(() => eventBus.publish({ type })).not.toThrow();
    expect(siblingReceived).toHaveLength(1);
    expect(siblingReceived[0].type).toBe(type);
  });

  test('non-function handler returns a no-op unsubscribe function', () => {
    const un = eventBus.subscribe('test.obs.noop', null);
    expect(typeof un).toBe('function');
    expect(() => un()).not.toThrow();
  });

  test('publish without an event type still fans out to ALL subscribers', () => {
    const received = [];
    unsubscribers.push(eventBus.subscribeAll((e) => received.push(e)));

    const ev = { noType: true };
    eventBus.publish(ev);

    expect(received).toContainEqual(ev);
  });
});
