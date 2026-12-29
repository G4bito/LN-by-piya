export function notificationKind({ type, id, title }) {
  // Reschedule decisions share a type, including declined requests.
  if (/declined/i.test(title || '') || type?.endsWith('_declined')) return 'declined';
  if (type === 'booking_cancelled' || type === 'booking_canceled') return 'cancelled';
  if (type === 'booking_confirmed' || id?.startsWith('booking-confirmed:')) return 'confirmed';
  return 'reminder';
}

export function notificationTitle(item) {
  if (item.title) return item.title;
  return ({
    confirmed: 'Booking confirmed',
    cancelled: 'Appointment cancelled',
    declined: 'Request declined',
    reminder: 'Appointment update',
  })[notificationKind(item)];
}

export function enqueueNotifications(queue, items, seen) {
  const ids = new Set([...seen, ...queue.map(item => item.id)]);
  const fresh = items.filter(item => {
    if (!item.id || item.read || ids.has(item.id)) return false;
    ids.add(item.id);
    return true;
  });
  return fresh.length ? [...queue, ...fresh] : queue;
}
