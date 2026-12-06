export function createJobLocks() {
  const locks = new Map();

  async function run(email, operation) {
    if (typeof operation !== "function") throw new TypeError("job lock operation must be a function");
    const key = String(email || "").trim().toLowerCase();
    if (!key) throw new TypeError("job lock email must be non-empty");

    const previous = locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    locks.set(key, current);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(key) === current) locks.delete(key);
    }
  }

  return {
    run,
    get size() {
      return locks.size;
    },
    clear() {
      locks.clear();
    },
  };
}
