'use strict';

/**
 * @template T
 * @param {Map<string, Promise<T>>} flights
 * @param {string} key
 * @param {() => Promise<T>} create
 * @param {boolean} [retain]
 */
// @provenance rule: rule_mw_pool_flight
function singleFlight(flights, key, create, retain = true) {
  const existing = flights.get(key);
  if (existing) return existing;
  const pending = Promise.resolve().then(create);
  flights.set(key, pending);
  const evict = () => {
    if (flights.get(key) === pending) flights.delete(key);
  };
  pending.then(retain ? undefined : evict, evict);
  return pending;
}

module.exports = { singleFlight };
