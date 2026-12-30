import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startPointerDrag, type DragHandlers } from './pointerDrag.ts';

function drag(handlers: Partial<DragHandlers> = {}) {
  const events = new EventTarget();
  const log: string[] = [];
  const classes = new Set<string>();
  const note = (name: string) => () => { log.push(name); };
  const stop = startPointerDrag(
    { move: (event) => event.clientX > 4, drop: note('drop'), abort: note('abort'), interrupt: note('interrupt'), clear: note('clear'), ...handlers },
    { events, body: { classList: { add: (x) => classes.add(x), remove: (x) => classes.delete(x) } }, selection: () => null, request: () => 1, cancel: () => {} },
  );
  const send = (type: string, props: object = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), props);
    events.dispatchEvent(event);
    return event;
  };
  const move = (clientX: number, buttons = 1) => send('pointermove', { clientX, buttons });
  return { log, classes, send, move, stop };
}

test('a press that does not reach the threshold drops nothing and keeps its click', () => {
  const d = drag();
  d.move(2);
  d.send('pointerup');
  assert.deepEqual(d.log, []);
  assert.equal(d.send('click').defaultPrevented, false);
});

test('a drag drops once and swallows the click that follows', () => {
  const d = drag();
  d.move(10);
  assert.ok(d.classes.has('select-none'));
  d.send('pointerup');
  d.send('pointerup');
  assert.deepEqual(d.log, ['drop']);
  assert.equal(d.classes.size, 0);
  assert.equal(d.send('click').defaultPrevented, true);
});

test('Escape aborts once, then the release only swallows the click', () => {
  const d = drag();
  d.move(10);
  assert.equal(d.send('keydown', { key: 'Escape' }).defaultPrevented, true);
  d.move(20);
  d.send('pointerup');
  assert.deepEqual(d.log, ['abort']);
  assert.equal(d.send('click').defaultPrevented, true);
});

test('Escape before the drag starts is left to the page', () => {
  const d = drag();
  assert.equal(d.send('keydown', { key: 'Escape' }).defaultPrevented, false);
});

test('a lost button, a cancelled pointer and a blur interrupt', () => {
  for (const end of ['pointercancel', 'blur']) {
    const d = drag();
    d.move(10);
    d.send(end);
    assert.deepEqual(d.log, ['interrupt']);
  }
  const d = drag();
  d.move(10);
  d.move(10, 0);
  assert.deepEqual(d.log, ['interrupt']);
});

test('stopping from outside clears the visuals and listens no more', () => {
  const d = drag();
  d.move(10);
  d.stop();
  d.send('pointerup');
  assert.deepEqual(d.log, ['clear']);
  assert.equal(d.classes.size, 0);
});
