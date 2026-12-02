import { describe, expect, it, vi } from 'vitest'
import { createJSONStorage, persist } from 'zustand/middleware'
import { createStore, transact } from 'zustand/vanilla'

type CounterState = {
  count: number
  inc: () => void
}

const createCounterStore = (
  setItem: ReturnType<typeof vi.fn>,
  name = 'transact-counter',
) =>
  createStore(
    persist<CounterState, [], []>(
      (set) => ({
        count: 0,
        inc: () => set((state) => ({ count: state.count + 1 })),
      }),
      {
        name,
        storage: createJSONStorage(
          () =>
            ({
              getItem: () => null,
              setItem,
              removeItem: vi.fn(),
            }) as any,
        ),
      },
    ),
  )

describe('persist middleware inside transact()', () => {
  it('does not write during the transaction, writes once at commit', () => {
    const setItem = vi.fn()
    const store = createCounterStore(setItem)

    transact(() => {
      store.getState().inc()
      store.getState().inc()
      expect(store.getState().count).toBe(2)
      expect(setItem).not.toHaveBeenCalled()
    })

    expect(setItem).toHaveBeenCalledTimes(1)
    expect(JSON.parse(setItem.mock.calls[0]![1] as string).state).toEqual({
      count: 2,
    })
  })

  it('partializes the final committed state, not an intermediate one', () => {
    const setItem = vi.fn()
    type PlainState = { count: number }
    const store = createStore(
      persist<PlainState, [], []>(
        () => ({
          count: 0,
        }),
        {
          name: 'partialize',
          storage: createJSONStorage(
            () =>
              ({
                getItem: () => null,
                setItem,
                removeItem: vi.fn(),
              }) as any,
          ),
          partialize: (state: PlainState) => ({ count: state.count }),
        },
      ),
    )

    transact(() => {
      store.setState((state) => ({ count: state.count + 1 }))
      store.setState((state) => ({ count: state.count + 1 }))
      store.setState((state) => ({ count: state.count + 1 }))
    })

    expect(JSON.parse(setItem.mock.calls[0]![1] as string).state).toEqual({
      count: 3,
    })
  })

  it('never writes and restores state when the transaction throws', () => {
    const setItem = vi.fn()
    const store = createCounterStore(setItem)

    expect(() =>
      transact(() => {
        store.getState().inc()
        throw new Error('validation failed')
      }),
    ).toThrow('validation failed')

    expect(setItem).not.toHaveBeenCalled()
    expect(store.getState().count).toBe(0)
  })

  it('rolls back every store when a commit-time write fails', () => {
    const storeA = createCounterStore(vi.fn(), 'a')
    const failingSetItem = vi.fn(() => {
      throw new Error('disk full')
    })
    const storeB = createCounterStore(failingSetItem, 'b')

    expect(() =>
      transact(() => {
        storeA.getState().inc()
        storeB.getState().inc()
      }),
    ).toThrow('disk full')

    expect(storeA.getState().count).toBe(0)
    expect(storeB.getState().count).toBe(0)
  })

  it('rolls back when an async storage write rejects', async () => {
    const setItem = vi.fn(async () => {
      throw new Error('network down')
    })
    const store = createStore(
      persist<CounterState, [], []>(
        (set) => ({
          count: 0,
          inc: () => set((state) => ({ count: state.count + 1 })),
        }),
        {
          name: 'async-fail',
          storage: createJSONStorage(
            () =>
              ({
                getItem: async () => null,
                setItem,
                removeItem: vi.fn(),
              }) as any,
          ),
        },
      ),
    )

    await expect(
      transact(async () => {
        store.getState().inc()
        await Promise.resolve()
      }),
    ).rejects.toThrow('network down')

    expect(store.getState().count).toBe(0)
  })

  it('keeps writing immediately outside of a transaction', () => {
    const setItem = vi.fn()
    const store = createCounterStore(setItem, 'outside')

    store.getState().inc()
    expect(setItem).toHaveBeenCalledTimes(1)
    store.getState().inc()
    expect(setItem).toHaveBeenCalledTimes(2)
  })
})
