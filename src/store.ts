import { useSyncExternalStore } from "react";

/**
 * A value outside React that components read with `use()`. Jobs and windows finish into these,
 * so their results don't depend on which screen is mounted.
 */
export function createStore<T>(initial: T) {
  let value = initial;
  const subscribers = new Set<() => void>();
  const subscribe = (fn: () => void) => {
    subscribers.add(fn);
    return () => {
      subscribers.delete(fn);
    };
  };
  return {
    get: () => value,
    set(next: T | ((prev: T) => T)) {
      value = typeof next === "function" ? (next as (prev: T) => T)(value) : next;
      subscribers.forEach((fn) => fn());
    },
    subscribe,
    use: () => useSyncExternalStore(subscribe, () => value),
  };
}
