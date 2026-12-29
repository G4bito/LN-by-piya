import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationKind, notificationTitle, enqueueNotifications } from '../src/notificationUi.js';

test('only confirmations receive a check', () => {
  assert.equal(notificationKind({ id: 'booking-confirmed:1' }), 'confirmed');
  assert.equal(notificationKind({ type: 'booking_cancelled' }), 'cancelled');
  assert.equal(notificationKind({ type: 'booking_rescheduled', title: 'Reschedule Request Declined' }), 'declined');
  assert.equal(notificationKind({ type: 'cancellation_request_sent' }), 'reminder');
  assert.equal(notificationTitle({ type: 'booking_cancelled' }), 'Appointment cancelled');
});

test('unread updates queue in order without repeats from database snapshots', () => {
  const items = [{id:'a'}, {id:'b'}, {id:'c', read:true}, {id:'d'}];
  const queue = enqueueNotifications([], items, ['d']);
  assert.deepEqual(queue, items.slice(0,2));
  assert.deepEqual(enqueueNotifications(queue.slice(1), items, ['a','d']), [items[1]]);
});
