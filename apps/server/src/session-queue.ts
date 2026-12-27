/** Per-server FIFO barriers. Reserve before parallel work, wait only to
 * commit. Finishing an aborted middle turn must not release its successors
 * ahead of a still-running earlier turn. Entries contain no message text. */
export function createSessionQueue() {
  const tails = new Map<string, Promise<void>>();

  function reserve(id: string) {
    const previous = tails.get(id);
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const tail = previous ? previous.then(() => done) : done;
    tails.set(id, tail);
    void tail.then(() => {
      if (tails.get(id) === tail) tails.delete(id);
    });
    return { previous, release };
  }

  async function run<T>(id: string, action: () => Promise<T>) {
    const slot = reserve(id);
    try {
      if (slot.previous) await slot.previous;
      return await action();
    } finally {
      slot.release();
    }
  }

  return { reserve, run, busy: (id: string) => tails.has(id) };
}
