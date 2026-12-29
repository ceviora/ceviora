/**
 * Defers construction of an object until it is first used.
 *
 * Used for module-level singletons that open a connection in their constructor (BullMQ Queue / Worker / QueueEvents),
 * so that importing the module (for example while `next build` collects page data) does not connect to Redis.
 * Methods are bound to the real instance, so private fields keep working.
 */
export function lazyInstance<T extends object>(factory: () => T): T {
  let instance: T | undefined;
  const get = (): T => (instance ??= factory());

  const proxy = new Proxy({} as T, {
    get(_target, prop) {
      // `await lazy` / Promise.resolve(lazy) reads `then`; do not construct the instance just to find it has none
      if (prop === 'then' && instance === undefined) return undefined;
      const target = get();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(_target, prop, value) {
      const target = get();
      return Reflect.set(target, prop, value, target);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(get());
    },
    has(_target, prop) {
      return Reflect.has(get(), prop);
    },
  });

  created.set(proxy, () => instance !== undefined);
  return proxy;
}

const created = new WeakMap<object, () => boolean>();

/** Whether the lazy instance has been constructed (use it to avoid constructing an object just to close it). */
export function isLazyInstanceCreated(lazy: object): boolean {
  return created.get(lazy)?.() ?? true;
}
