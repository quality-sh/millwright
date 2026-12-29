import type { Flights } from './types/contracts.js';

// @provenance rule: rule_mw_pool_flight
function singleFlight<K, V>(flights: Flights<K, V>, key: K, create: () => Promise<V>, retain = true): Promise<V> {
  const existing = flights.get(key);
  if (existing) {
    return existing;
  }
  const pending = Promise.resolve().then(create);
  flights.set(key, pending);
  const evict = () => {
    if (flights.get(key) === pending) {
      flights.delete(key);
    }
  };
  pending.then(retain ? undefined : evict, evict);
  return pending;
}

export { singleFlight };
