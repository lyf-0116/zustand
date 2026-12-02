import { describe, expect, it, vi } from 'vitest'
import {
  createStore,
  registerTransactionHooks,
  transact,
} from 'zustand/vanilla'

// To avoid include react deps on vanilla version
vi.mock('react', () => ({}))

describe('transact()', () => {
  it('commits when the callback succeeds', () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))
    transact(() => {
      store.setState({ count: 1 })
    })
    expect(store.getState().count).toBe(1)
  })

  it('makes writes visible immediately through get()', () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))
    transact(() => {
      store.setState({ count: 1 })
      expect(store.getState().count).toBe(1)
      store.setState((state) => ({ count: state.count + 1 }))
      expect(store.getState().count).toBe(2)
    })
    expect(store.getState().count).toBe(2)
  })

  it('notifies listeners for each in-transaction change, then on rollback', () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))
    const listener = vi.fn()
    store.subscribe(listener)

    expect(() =>
      transact(() => {
        store.setState({ count: 1 })
        store.setState({ count: 2 })
        throw new Error('validation failed')
      }),
    ).toThrow('validation failed')

    expect(store.getState().count).toBe(0)
    expect(listener).toHaveBeenCalledTimes(3)
    expect(listener.mock.calls.map((call) => call[0]!.count)).toEqual([1, 2, 0])
    expect(listener.mock.calls[2]![2]).toBe(true)
  })

  it('rolls back every participating store when one store throws', () => {
    const storeA = createStore<{ count: number }>()(() => ({ count: 0 }))
    const storeB = createStore<{ count: number }>()(() => ({ count: 0 }))

    expect(() =>
      transact(() => {
        storeA.setState({ count: 1 })
        storeB.setState({ count: 1 })
        throw new Error('second step failed')
      }),
    ).toThrow('second step failed')

    expect(storeA.getState().count).toBe(0)
    expect(storeB.getState().count).toBe(0)
  })

  it('restores deleted keys with a full replace', () => {
    const store = createStore<{ a?: number; b?: number }>()(() => ({
      a: 1,
      b: 2,
    }))

    expect(() =>
      transact(() => {
        store.setState(
          { a: undefined } as unknown as {
            a?: number
            b?: number
          },
          true,
        )
        expect('a' in store.getState()).toBe(true)
        throw new Error('rollback')
      }),
    ).toThrow('rollback')

    expect(store.getState()).toEqual({ a: 1, b: 2 })
    expect('a' in store.getState()).toBe(true)
  })

  it('does not touch stores that never joined the transaction', () => {
    const touched = createStore<{ count: number }>()(() => ({ count: 0 }))
    const untouched = createStore<{ count: number }>()(() => ({ count: 99 }))

    expect(() =>
      transact(() => {
        touched.setState({ count: 1 })
        throw new Error('rollback')
      }),
    ).toThrow('rollback')

    expect(touched.getState().count).toBe(0)
    expect(untouched.getState().count).toBe(99)
  })

  it('merges nested calls into the outermost transaction', () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))

    expect(() =>
      transact(() => {
        store.setState({ count: 1 })
        transact(() => {
          store.setState({ count: 2 })
        })
        expect(store.getState().count).toBe(2)
        throw new Error('outer fails')
      }),
    ).toThrow('outer fails')

    expect(store.getState().count).toBe(0)
  })

  it('keeps independent transactions sequential', () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))

    transact(() => store.setState({ count: 1 }))
    transact(() => store.setState({ count: 2 }))
    expect(store.getState().count).toBe(2)

    expect(() =>
      transact(() => {
        store.setState({ count: 3 })
        throw new Error('rollback')
      }),
    ).toThrow('rollback')
    expect(store.getState().count).toBe(2)
  })

  it('orders reentrant updates emitted from listeners and rolls them back', () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))
    const seen: number[] = []
    store.subscribe((state) => seen.push(state.count))

    store.subscribe((state, previousState) => {
      if (state.count === 5 && previousState.count === 0) {
        store.setState({ count: 7 })
      }
    })

    expect(() =>
      transact(() => {
        store.setState({ count: 5 })
        throw new Error('rollback')
      }),
    ).toThrow('rollback')

    expect(seen).toEqual([5, 7, 0])
    expect(store.getState().count).toBe(0)
  })

  it('rolls back an async transaction when the returned thenable rejects', async () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))

    await expect(
      transact(async () => {
        store.setState({ count: 1 })
        await Promise.resolve()
        throw new Error('async failure')
      }),
    ).rejects.toThrow('async failure')

    expect(store.getState().count).toBe(0)
  })

  it('commits an async transaction after the returned thenable resolves', async () => {
    const store = createStore<{ count: number }>()(() => ({ count: 0 }))

    const result = await transact(async () => {
      store.setState({ count: 1 })
      await Promise.resolve()
      return 'done'
    })

    expect(result).toBe('done')
    expect(store.getState().count).toBe(1)
  })

  it('runs every commit hook and rolls back all stores when one hook throws', () => {
    const storeA = createStore<{ count: number }>()(() => ({ count: 0 }))
    const storeB = createStore<{ count: number }>()(() => ({ count: 0 }))
    const order: string[] = []

    expect(() =>
      transact(() => {
        storeA.setState({ count: 1 })
        storeB.setState({ count: 1 })
        registerTransactionHooks(storeA as never, {
          onCommit: () => order.push('a-commit'),
          onRollback: () => order.push('a-rollback'),
        })
        registerTransactionHooks(storeB as never, {
          onCommit: () => {
            order.push('b-commit')
            throw new Error('commit failed')
          },
          onRollback: () => order.push('b-rollback'),
        })
      }),
    ).toThrow('commit failed')

    expect(order).toEqual(['a-commit', 'b-commit', 'a-rollback', 'b-rollback'])
    expect(storeA.getState().count).toBe(0)
    expect(storeB.getState().count).toBe(0)
  })
})
