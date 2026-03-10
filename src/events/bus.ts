import type { RunEvent } from "../types.js"

class Queue<T> implements AsyncIterable<T> {
  private items: T[] = []
  private waiters: Array<(value: IteratorResult<T>) => void> = []
  private ended = false

  push(value: T) {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ done: false, value })
      return
    }
    this.items.push(value)
  }

  close() {
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ done: false, value: this.items.shift() as T })
        }
        if (this.ended) return Promise.resolve({ done: true, value: undefined })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
    }
  }
}

export class EventBus {
  private queue = new Queue<RunEvent>()
  private listeners = new Map<string, Set<(event: RunEvent) => void>>()

  emit(event: RunEvent) {
    this.queue.push(event)
    for (const key of [event.type, "*"]) {
      for (const listener of this.listeners.get(key) ?? []) listener(event)
    }
  }

  on(type: string, listener: (event: RunEvent) => void) {
    const set = this.listeners.get(type) ?? new Set<(event: RunEvent) => void>()
    set.add(listener)
    this.listeners.set(type, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(type)
    }
  }

  events(): AsyncIterable<RunEvent> {
    return this.queue
  }

  close() {
    this.queue.close()
  }
}
