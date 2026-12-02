import { describe, expect, it, vi } from 'vitest'
import {
  createJSONStorage,
  persist,
  subscribeWithSelector,
} from 'zustand/middleware'
import { createStore, transact } from 'zustand/vanilla'

// To avoid include react deps on vanilla version
vi.mock('react', () => ({}))

describe('subscribeWithSelector inside transact()', () => {
  it('re-fires with the restored value after a rollback', () => {
    const store = createStore(
      subscribeWithSelector<{ count: number }>(() => ({ count: 0 })),
    )
    const spy = vi.fn()
    store.subscribe((state) => state.count, spy)

    expect(() =>
      transact(() => {
        store.setState({ count: 9 })
        throw new Error('rollback')
      }),
    ).toThrow('rollback')

    expect(store.getState().count).toBe(0)
    expect(spy.mock.calls.map((call) => call[0])).toEqual([9, 0])
    expect(spy).toHaveBeenLastCalledWith(0, 9)
  })

  it('bypasses equalityFn on rollback so the subscriber is not stuck', () => {
    const store = createStore(
      subscribeWithSelector<{ count: number }>(() => ({ count: 1 })),
    )
    const spy = vi.fn()
    const parity = (a: number, b: number) => a % 2 === b % 2
    store.subscribe((state) => state.count, spy, { equalityFn: parity })

    expect(() =>
      transact(() => {
        // 1 (odd) -> 2 (even) advances currentSlice to 2
        store.setState({ count: 2 })
        // 2 (even) -> 3 (odd) advances currentSlice to 3
        store.setState({ count: 3 })
        throw new Error('rollback')
        // rollback restores 1 (odd); parity(3, 1) is true, so without the
        // rollback bypass the notification would be swallowed and the
        // subscriber would stay on 3.
      }),
    ).toThrow('rollback')

    expect(store.getState().count).toBe(1)
    expect(spy).toHaveBeenLastCalledWith(1, 3)
  })

  it('does not fire for in-transaction changes swallowed by equalityFn', () => {
    const store = createStore(
      subscribeWithSelector<{ count: number }>(() => ({ count: 0 })),
    )
    const spy = vi.fn()
    const parity = (a: number, b: number) => a % 2 === b % 2
    store.subscribe((state) => state.count, spy, { equalityFn: parity })

    transact(() => {
      store.setState({ count: 1 }) // 0 even -> 1 odd, fires
      store.setState({ count: 3 }) // 1 odd -> 3 odd, swallowed
    })

    expect(spy.mock.calls.map((call) => call[0])).toEqual([1])
  })

  it('works together with the persist middleware', () => {
    const setItem = vi.fn()
    const store = createStore(
      subscribeWithSelector(
        persist<{ count: number }, [], []>(() => ({ count: 0 }), {
          name: 'combo',
          storage: createJSONStorage(
            () =>
              ({
                getItem: () => null,
                setItem,
                removeItem: vi.fn(),
              }) as any,
          ),
        }),
      ),
    )
    const spy = vi.fn()
    store.subscribe((state) => state.count, spy)

    expect(() =>
      transact(() => {
        store.setState({ count: 5 })
        throw new Error('nope')
      }),
    ).toThrow('nope')

    expect(store.getState().count).toBe(0)
    expect(setItem).not.toHaveBeenCalled()
    expect(spy).toHaveBeenLastCalledWith(0, 5)

    transact(() => store.setState({ count: 8 }))
    expect(store.getState().count).toBe(8)
    expect(setItem).toHaveBeenCalledTimes(1)
  })
})
