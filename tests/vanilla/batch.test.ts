import { describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'

describe('createStore batch notifications', () => {
  it('defers and coalesces subscriber notifications until the batch ends', () => {
    const calls: Array<[number, number]> = []
    const store = createStore(() => ({ count: 0 }))
    store.subscribe((state, prevState) => {
      calls.push([state.count, prevState.count])
    })

    store.batch(() => {
      store.setState({ count: 1 })
      store.setState({ count: 2 })
      expect(calls).toEqual([])
    })

    expect(calls).toEqual([[2, 0]])

    store.setState({ count: 3 })
    expect(calls).toEqual([
      [2, 0],
      [3, 2],
    ])
  })

  it('flushes once at the outermost nested batch boundary', () => {
    const listener = vi.fn()
    const store = createStore(() => ({ value: 0 }))
    store.subscribe(listener)

    store.batch(() => {
      store.setState({ value: 1 })
      store.batch(() => {
        store.setState({ value: 2 })
      })
      expect(listener).not.toHaveBeenCalled()
      store.setState({ value: 3 })
    })

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith({ value: 3 }, { value: 0 })
  })

  it('keeps the latest state readable inside the batch', () => {
    const store = createStore(() => ({ count: 0 }))

    store.batch(() => {
      store.setState({ count: 1 })
      expect(store.getState().count).toBe(1)
      store.setState((state) => ({ count: state.count + 1 }))
      expect(store.getState().count).toBe(2)
    })

    expect(store.getState().count).toBe(2)
  })

  it('flushes pending notifications when the batch callback throws', () => {
    const listener = vi.fn()
    const store = createStore(() => ({ count: 0 }))
    store.subscribe(listener)

    expect(() =>
      store.batch(() => {
        store.setState({ count: 1 })
        throw new Error('batch boom')
      }),
    ).toThrow('batch boom')

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith({ count: 1 }, { count: 0 })
  })
})
