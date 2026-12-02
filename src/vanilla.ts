type SetStateInternal<T> = {
  _(
    partial: T | Partial<T> | { _(state: T): T | Partial<T> }['_'],
    replace?: false,
  ): void
  _(state: T | { _(state: T): T }['_'], replace: true): void
}['_']

export interface StoreApi<T> {
  setState: SetStateInternal<T>
  getState: () => T
  getInitialState: () => T
  subscribe: (
    listener: (state: T, prevState: T, rollback?: boolean) => void,
  ) => () => void
}

export type ExtractState<S> = S extends { getState: () => infer T } ? T : never

type Get<T, K, F> = K extends keyof T ? T[K] : F

export type TransactionPhase = 'pending' | 'committing' | 'rolling-back'

export type TransactionHooks = {
  onCommit: () => unknown
  onRollback: () => void
}

type InternalStoreApi<T> = StoreApi<T>

type InternalAnyStoreApi = InternalStoreApi<unknown>

type TransactionInternals = {
  snapshot: () => unknown
  restore: (snapshot: unknown) => void
}

const transactionInternals = new WeakMap<
  InternalAnyStoreApi,
  TransactionInternals
>()

type QueueEntry<T> = {
  state: T
  previousState: T
  rollback: boolean
}

type TransactionStore<T> = {
  api: InternalAnyStoreApi
  snapshot: T
  hooks: Set<TransactionHooks>
}

type Transaction = {
  phase: TransactionPhase
  stores: Map<InternalAnyStoreApi, TransactionStore<unknown>>
}

let activeTransaction: Transaction | undefined

const getInternalApi = <T>(api: StoreApi<T>): InternalAnyStoreApi =>
  api as InternalStoreApi<unknown>

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown>)?.then === 'function'

/**
 * Registers transaction lifecycle hooks on a store. Middlewares use this so
 * their side effects (for example a persist write) run once at the transaction
 * commit point against the final state, and are skipped on rollback.
 */
export const registerTransactionHooks = (
  api: StoreApi<unknown>,
  hooks: TransactionHooks,
): void => {
  if (!activeTransaction || activeTransaction.phase === 'rolling-back') {
    throw new Error(
      'Transaction hooks can only be registered while a transaction is active',
    )
  }
  const store = activeTransaction.stores.get(getInternalApi(api))
  if (!store || store.hooks.has(hooks)) {
    return
  }
  store.hooks.add(hooks)
}

export const isTransactionActive = (): boolean =>
  activeTransaction !== undefined

/**
 * Runs `fn` inside a cross-store transaction.
 *
 * Every `setState` applied to a participating store takes effect immediately,
 * so validation, `immer`'s `produce` and `partialize` always observe the live
 * state through `get()`. A `pending`/`flushing` state machine keeps change
 * notifications ordered, including reentrant updates emitted from listeners.
 * If `fn` (or the commit phase) throws, every participating store is restored
 * to the state it had when the transaction first touched it, using a full
 * `replace` so keys removed during the transaction do not survive the rollback.
 *
 * Nested calls join the outermost transaction; only that transaction commits or
 * rolls back. A thenable returned by `fn` is awaited, which extends the same
 * guarantees to asynchronous flows and async persist storages.
 */
export function transact<Result>(fn: () => PromiseLike<Result>): Promise<Result>
export function transact<Result>(fn: () => Result): Result
export function transact<Result>(fn: () => Result | PromiseLike<Result>) {
  // Nested transactions merge into the outermost one.
  if (activeTransaction !== undefined) {
    return fn()
  }

  const transaction: Transaction = { phase: 'pending', stores: new Map() }
  activeTransaction = transaction

  let result: Result | PromiseLike<Result>
  try {
    result = fn()
  } catch (error) {
    rollbackTransaction(transaction)
    activeTransaction = undefined
    throw error
  }

  if (!isThenable(result)) {
    try {
      commitTransaction(transaction)
    } catch (error) {
      rollbackTransaction(transaction)
      activeTransaction = undefined
      throw error
    }
    activeTransaction = undefined
    return result
  }

  return Promise.resolve(result)
    .then((value) =>
      Promise.resolve(commitTransaction(transaction)).then(() => value),
    )
    .catch((error) => {
      if (transaction.phase !== 'rolling-back') {
        rollbackTransaction(transaction)
      }
      throw error
    })
    .finally(() => {
      activeTransaction = undefined
    })
}

const commitTransaction = (transaction: Transaction): unknown => {
  transaction.phase = 'committing'
  const results: unknown[] = []
  transaction.stores.forEach((store) => {
    store.hooks.forEach((hooks) => results.push(hooks.onCommit()))
  })
  return results.some(isThenable)
    ? Promise.all(results.map((result) => Promise.resolve(result)))
    : undefined
}

const rollbackTransaction = (transaction: Transaction) => {
  transaction.phase = 'rolling-back'
  transaction.stores.forEach((store) => {
    store.hooks.forEach((hooks) => hooks.onRollback())
    transactionInternals.get(store.api)?.restore(store.snapshot)
  })
}

export type Mutate<S, Ms> = number extends Ms['length' & keyof Ms]
  ? S
  : Ms extends []
    ? S
    : Ms extends [[infer Mi, infer Ma], ...infer Mrs]
      ? Mutate<StoreMutators<S, Ma>[Mi & StoreMutatorIdentifier], Mrs>
      : never

export type StateCreator<
  T,
  Mis extends [StoreMutatorIdentifier, unknown][] = [],
  Mos extends [StoreMutatorIdentifier, unknown][] = [],
  U = T,
> = ((
  setState: Get<Mutate<StoreApi<T>, Mis>, 'setState', never>,
  getState: Get<Mutate<StoreApi<T>, Mis>, 'getState', never>,
  store: Mutate<StoreApi<T>, Mis>,
) => U) & { $$storeMutators?: Mos }

// eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-empty-object-type
export interface StoreMutators<S, A> {}
export type StoreMutatorIdentifier = keyof StoreMutators<unknown, unknown>

type CreateStore = {
  <T, Mos extends [StoreMutatorIdentifier, unknown][] = []>(
    initializer: StateCreator<T, [], Mos>,
  ): Mutate<StoreApi<T>, Mos>

  <T>(): <Mos extends [StoreMutatorIdentifier, unknown][] = []>(
    initializer: StateCreator<T, [], Mos>,
  ) => Mutate<StoreApi<T>, Mos>
}

type CreateStoreImpl = <
  T,
  Mos extends [StoreMutatorIdentifier, unknown][] = [],
>(
  initializer: StateCreator<T, [], Mos>,
) => Mutate<StoreApi<T>, Mos>

const createStoreImpl: CreateStoreImpl = (createState) => {
  type TState = ReturnType<typeof createState>
  type Listener = (
    state: TState,
    previousState: TState,
    rollback?: boolean,
  ) => void
  let state: TState
  const listeners: Set<Listener> = new Set()
  // 'pending': a mutation was applied and its notification is due.
  // 'flushing': notifications are running; reentrant updates are queued behind
  // the current flush so listeners always observe an ordered state trail.
  let flushPhase: 'idle' | 'pending' | 'flushing' = 'idle'
  let queue: QueueEntry<TState>[] = []

  const flush = () => {
    if (flushPhase !== 'pending') {
      return
    }
    const pending = queue
    queue = []
    flushPhase = 'flushing'
    pending.forEach((entry) => {
      listeners.forEach((listener) => {
        if (entry.rollback) {
          listener(entry.state, entry.previousState, true)
        } else {
          listener(entry.state, entry.previousState)
        }
      })
    })
    if (queue.length > 0) {
      flushPhase = 'pending'
      flush()
    } else {
      flushPhase = 'idle'
    }
  }

  const joinTransaction = (): TransactionStore<TState> | undefined => {
    if (!activeTransaction) {
      return undefined
    }
    const internalApi = getInternalApi(api)
    let store = activeTransaction.stores.get(internalApi) as
      TransactionStore<TState> | undefined
    if (!store) {
      store = {
        api: internalApi,
        // The state before the transaction's first mutation of this store.
        // Captured by `setState` before applying that first mutation.
        snapshot: state,
        hooks: new Set(),
      }
      activeTransaction.stores.set(internalApi, store)
    }
    return store
  }

  const notify = (nextState: TState, previousState: TState) => {
    joinTransaction()
    queue.push({ state: nextState, previousState, rollback: false })
    if (flushPhase === 'flushing') {
      return
    }
    flushPhase = 'pending'
    flush()
  }

  const notifyRollback = (nextState: TState, previousState: TState) => {
    queue.push({ state: nextState, previousState, rollback: true })
    if (flushPhase === 'flushing') {
      return
    }
    flushPhase = 'pending'
    flush()
  }

  const setState: StoreApi<TState>['setState'] = (partial, replace) => {
    // TODO: Remove type assertion once https://github.com/microsoft/TypeScript/issues/37663 is resolved
    // https://github.com/microsoft/TypeScript/issues/37663#issuecomment-759728342
    const nextState =
      typeof partial === 'function'
        ? (partial as (state: TState) => TState)(state)
        : partial
    if (!Object.is(nextState, state)) {
      const previousState = state
      // Join before mutating so the snapshot captures the pre-transaction
      // state. A no-op `joinTransaction()` inside `notify()` keeps the store
      // registered for stores that only observe notifications.
      joinTransaction()
      state =
        (replace ?? (typeof nextState !== 'object' || nextState === null))
          ? (nextState as TState)
          : Object.assign({}, state, nextState as Partial<TState>)
      notify(state, previousState)
    }
  }

  const getState: StoreApi<TState>['getState'] = () => state

  const getInitialState: StoreApi<TState>['getInitialState'] = () =>
    initialState

  const subscribe: StoreApi<TState>['subscribe'] = (listener) => {
    listeners.add(listener)
    // Unsubscribe
    return () => listeners.delete(listener)
  }

  const api: StoreApi<TState> = {
    setState,
    getState,
    getInitialState,
    subscribe,
  }
  transactionInternals.set(getInternalApi(api), {
    snapshot: () => state,
    restore: (snapshot) => {
      const nextState = snapshot as TState
      if (Object.is(nextState, state)) {
        return
      }
      const previousState = state
      state = nextState
      // Discard every in-transaction notification: subscribers must jump
      // straight back to the pre-transaction state.
      queue = []
      flushPhase = 'idle'
      notifyRollback(state, previousState)
    },
  })
  const initialState = (state = createState(setState, getState, api))
  return api as never
}

export const createStore = ((createState) =>
  createState ? createStoreImpl(createState) : createStoreImpl) as CreateStore
