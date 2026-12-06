interface AdmissionState {
  active: number;
  exclusive: boolean;
  drained?: () => void;
  tail: Promise<void>;
}

/** Shared calls may overlap; exclusive maintenance closes admission before draining. */
export class ConnectionAdmission {
  private readonly states = new Map<string, AdmissionState>();

  enter(connectionId: string): (() => void) | undefined {
    let state = this.states.get(connectionId);
    if (state?.exclusive) return undefined;
    if (!state) {
      state = { active: 0, exclusive: false, tail: Promise.resolve() };
      this.states.set(connectionId, state);
    }
    state.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.active--;
      if (!state.active) {
        state.drained?.();
        if (!state.exclusive) this.states.delete(connectionId);
      }
    };
  }

  exclusive<T>(connectionId: string, operation: () => Promise<T>): Promise<T> {
    return this.exclusiveMany([connectionId], operation);
  }

  async exclusiveMany<T>(connectionIds: readonly string[], operation: () => Promise<T>): Promise<T> {
    // Reserve the complete ordered group synchronously, before yielding or draining.
    // Overlapping groups therefore cannot acquire their queues in opposite orders.
    const reservations = [...new Set(connectionIds)].sort().map(connectionId => {
      let state = this.states.get(connectionId);
      if (!state) {
        state = { active: 0, exclusive: false, tail: Promise.resolve() };
        this.states.set(connectionId, state);
      }
      state.exclusive = true;
      const previous = state.tail;
      let unlock!: () => void;
      const tail = new Promise<void>(resolve => { unlock = resolve; });
      state.tail = tail;
      return { connectionId, state, previous, tail, unlock };
    });
    try {
      for (const { state, previous } of reservations) {
        await previous;
        if (state.active) await new Promise<void>(resolve => { state.drained = resolve; });
        delete state.drained;
      }
      return await operation();
    } finally {
      for (const { connectionId, state, tail, unlock } of reservations) {
        if (state.tail === tail) this.states.delete(connectionId);
        unlock();
      }
    }
  }
}
