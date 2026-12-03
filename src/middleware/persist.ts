import type {
  StateCreator,
  StoreApi,
  StoreMutatorIdentifier,
} from '../vanilla.ts'

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | PromiseLike<string | null>
  setItem: (name: string, value: string) => R
  removeItem: (name: string) => R
}

export type StorageValue<S> = {
  state: S
  version?: number
}

export interface PersistStorage<S, R = unknown> {
  getItem: (
    name: string,
  ) => StorageValue<S> | null | PromiseLike<StorageValue<S> | null>
  setItem: (name: string, value: StorageValue<S>) => R
  removeItem: (name: string) => R
}

type JsonStorageOptions = {
  reviver?: (key: string, value: unknown) => unknown
  replacer?: (key: string, value: unknown) => unknown
}

export function createJSONStorage<S, R = unknown>(
  getStorage: () => StateStorage<R>,
  options?: JsonStorageOptions,
): PersistStorage<S, unknown> | undefined {
  let storage: StateStorage<R> | undefined
  try {
    storage = getStorage()
  } catch {
    // prevent error if the storage is not defined (e.g. when server side rendering a page)
    return
  }
  const persistStorage: PersistStorage<S, R> = {
    getItem: (name) => {
      const parse = (str: string | null) => {
        if (str === null) {
          return null
        }
        return JSON.parse(str, options?.reviver) as StorageValue<S>
      }
      const str = storage.getItem(name) ?? null
      if (isPromiseLike(str)) {
        return str.then(parse)
      }
      return parse(str)
    },
    setItem: (name, newValue) =>
      storage.setItem(name, JSON.stringify(newValue, options?.replacer)),
    removeItem: (name) => storage.removeItem(name),
  }
  return persistStorage
}

export interface PersistOptions<
  S,
  PersistedState = S,
  PersistReturn = unknown,
> {
  /** Name of the storage (must be unique) */
  name: string
  /**
   * Use a custom persist storage.
   *
   * Combining `createJSONStorage` helps creating a persist storage
   * with JSON.parse and JSON.stringify.
   *
   * @default createJSONStorage(() => window.localStorage)
   */
  storage?: PersistStorage<PersistedState, PersistReturn> | undefined
  /**
   * Filter the persisted value.
   *
   * @params state The state's value
   */
  partialize?: (state: S) => PersistedState
  /**
   * A function returning another (optional) function.
   * The main function will be called before the state rehydration.
   * The returned function will be called after the state rehydration or when an error occurred.
   */
  onRehydrateStorage?: (
    state: S,
  ) => ((state?: S, error?: unknown) => void) | void
  /**
   * If the stored state's version mismatch the one specified here, the storage will not be used.
   * This is useful when adding a breaking change to your store.
   */
  version?: number
  /**
   * A function to perform persisted state migration.
   * This function will be called when persisted state versions mismatch with the one specified here.
   */
  migrate?: (
    persistedState: unknown,
    version: number,
  ) => PersistedState | PromiseLike<PersistedState>
  /**
   * A function to perform custom hydration merges when combining the stored state with the current one.
   * By default, this function does a shallow merge.
   */
  merge?: (persistedState: unknown, currentState: S) => S

  /**
   * An optional boolean that will prevent the persist middleware from triggering hydration on initialization,
   * This allows you to call `rehydrate()` at a specific point in your apps rendering life-cycle.
   *
   * This is useful in SSR application.
   *
   * @default false
   */
  skipHydration?: boolean
}

type PersistListener<S> = (state: S) => void

type HydrationGeneration = {
  id: number
  // Top-level keys written by user code while this generation was pending.
  userKeys: Set<string>
  // The merged hydration state has been committed to the store.
  committed: boolean
  // This generation's single terminal settlement has run.
  settled: boolean
}

type StorePersist<S, Ps, Pr> = S extends {
  getState: () => infer T
  setState: {
    // capture both overloads of setState
    (...args: infer Sa1): infer Sr1
    (...args: infer Sa2): infer Sr2
  }
}
  ? {
      setState(...args: Sa1): Sr1 | Pr
      setState(...args: Sa2): Sr2 | Pr
      persist: {
        setOptions: (options: Partial<PersistOptions<T, Ps, Pr>>) => void
        clearStorage: () => void
        rehydrate: () => Promise<void>
        hasHydrated: () => boolean
        onHydrate: (fn: PersistListener<T>) => () => void
        onFinishHydration: (fn: PersistListener<T>) => () => void
        getOptions: () => Partial<PersistOptions<T, Ps, Pr>>
      }
    }
  : never

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown>)?.then === 'function'

const toSyncThenable = <Value>(value: Value): PromiseLike<Value> => ({
  then(onFulfilled) {
    return onFulfilled
      ? toThenable(onFulfilled)(value)
      : (this as PromiseLike<any>)
  },
})

const toThenable =
  <Result, Input>(fn: (input: Input) => Result | PromiseLike<Result>) =>
  (input: Input): PromiseLike<Result> => {
    try {
      const result = fn(input)
      return isPromiseLike(result) ? result : toSyncThenable(result as Result)
    } catch (error) {
      return {
        then(_onFulfilled, onRejected) {
          return onRejected
            ? toThenable(onRejected)(error)
            : (this as PromiseLike<any>)
        },
      }
    }
  }

const persistImpl: PersistImpl = (config, baseOptions) => (set, get, api) => {
  type S = ReturnType<typeof config>
  let options = {
    storage: createJSONStorage<S, void>(() => window.localStorage),
    partialize: (state: S) => state,
    version: 0,
    merge: (persistedState: unknown, currentState: S) => ({
      ...currentState,
      ...(persistedState as object),
    }),
    ...baseOptions,
  }

  let hasHydrated = false
  // Monotonic generation counter. Every hydrate() takes the next id and
  // clearStorage() bumps it too, so any in-flight generation can be
  // invalidated by a newer hydration or by clearing the storage.
  let hydrationVersion = 0
  let activeGeneration: HydrationGeneration | null = null
  const hydrationListeners = new Set<PersistListener<S>>()
  const finishHydrationListeners = new Set<PersistListener<S>>()
  let storage = options.storage

  if (!storage) {
    return config(
      (...args) => {
        console.warn(
          `[zustand persist middleware] Unable to update item '${options.name}', the given storage is currently unavailable.`,
        )
        set(...(args as Parameters<typeof set>))
      },
      get,
      api,
    )
  }

  const setItem = () => {
    const state = options.partialize({ ...get() })
    return (storage as PersistStorage<S, unknown>).setItem(options.name, {
      state,
      version: options.version,
    })
  }

  const savedSetState = api.setState

  // Capture the top-level keys touched by a user write that happens while the
  // current hydration generation is pending. Object partials expose their
  // keys directly; functional updaters are wrapped so the keys of the state
  // they return are recorded when the store applies the update.
  const trackWriteArgs = (args: unknown[]): unknown[] => {
    const generation = activeGeneration
    if (
      !generation ||
      generation.committed ||
      generation.id !== hydrationVersion
    ) {
      return args
    }
    const [partial, ...rest] = args
    if (typeof partial === 'function') {
      const updater = partial as (state: S) => S | Partial<S>
      return [
        (currentState: S) => {
          const nextState = updater(currentState)
          if (nextState && typeof nextState === 'object') {
            for (const key of Object.keys(nextState as object)) {
              generation.userKeys.add(key)
            }
          }
          return nextState
        },
        ...rest,
      ]
    }
    if (partial && typeof partial === 'object') {
      for (const key of Object.keys(partial as object)) {
        generation.userKeys.add(key)
      }
    }
    return args
  }

  api.setState = (...args) => {
    savedSetState(
      ...(trackWriteArgs(args as unknown[]) as Parameters<
        typeof savedSetState
      >),
    )
    return setItem()
  }

  const configResult = config(
    (...args) => {
      set(...(trackWriteArgs(args as unknown[]) as Parameters<typeof set>))
      return setItem()
    },
    get,
    api,
  )

  api.getInitialState = () => configResult

  // a workaround to solve the issue of not storing rehydrated state in sync storage
  // the set(state) value would be later overridden with initial state by create()
  // to avoid this, we merge the state from localStorage into the initial state.
  let stateFromStorage: S | undefined

  // Settle one hydration generation exactly once. Only the current generation
  // may settle: a generation superseded by a newer hydrate() or invalidated
  // by clearStorage() is discarded without flipping hasHydrated, invoking the
  // post-rehydration callback, or notifying finish listeners.
  const finalizeHydration = (
    generation: HydrationGeneration,
    postRehydrationCallback: ((state?: S, error?: unknown) => void) | undefined,
    outcome: { ok: true } | { ok: false; error: unknown },
  ) => {
    if (generation.id !== hydrationVersion || generation.settled) {
      return
    }
    generation.settled = true
    // Reaching a terminal state (committed, or a read/parse/migration
    // failure) counts as hydrated so finish listeners and loading skeletons
    // gated on this flag are always released.
    hasHydrated = true

    const latestState = get() ?? configResult

    if (outcome.ok) {
      // Keep stateFromStorage pointing at the latest state in case the
      // post-rehydration callback updated it (synchronous create() path).
      stateFromStorage = latestState as S
      try {
        postRehydrationCallback?.(latestState, undefined)
      } catch {
        // A throwing rehydration callback must not block settlement.
      }
      stateFromStorage = get() ?? stateFromStorage
    } else {
      try {
        postRehydrationCallback?.(undefined, outcome.error)
      } catch {
        // A throwing rehydration callback must not block settlement.
      }
    }

    finishHydrationListeners.forEach((cb) => {
      try {
        cb(get() ?? latestState)
      } catch {
        // Continue notifying the remaining finish listeners.
      }
    })
  }

  // rehydrate initial state with existing stored state
  const hydrate = () => {
    if (!storage) return

    // On the first invocation of 'hydrate', state will not yet be defined (this is
    // true for both the 'asynchronous' and 'synchronous' case). Pass 'configResult'
    // as a backup  to 'get()' so listeners and 'onRehydrateStorage' are called with
    // the latest available state.

    // A fresh generation invalidates any in-flight hydration.
    const generation: HydrationGeneration = {
      id: ++hydrationVersion,
      userKeys: new Set<string>(),
      committed: false,
      settled: false,
    }
    activeGeneration = generation
    hasHydrated = false
    hydrationListeners.forEach((cb) => cb(get() ?? configResult))

    const postRehydrationCallback = (options.onRehydrateStorage?.(
      get() ?? configResult,
    ) ?? undefined) as ((state?: S, error?: unknown) => void) | undefined

    const isCurrentGeneration = () => generation.id === hydrationVersion

    // bind is used to avoid `TypeError: Illegal invocation` error
    return toThenable(storage.getItem.bind(storage))(options.name)
      .then((deserializedStorageValue) => {
        if (deserializedStorageValue) {
          if (
            typeof deserializedStorageValue.version === 'number' &&
            deserializedStorageValue.version !== options.version
          ) {
            if (options.migrate) {
              const migration = options.migrate(
                deserializedStorageValue.state,
                deserializedStorageValue.version,
              )
              if (isPromiseLike(migration)) {
                return migration.then((result) => [true, result] as const)
              }
              return [true, migration] as const
            }
            console.error(
              `State loaded from storage couldn't be migrated since no migrate function was provided`,
            )
          } else {
            return [false, deserializedStorageValue.state] as const
          }
        }
        return [false, undefined] as const
      })
      .then((migrationResult) => {
        // Abort if a newer hydration has started
        if (!isCurrentGeneration()) {
          return
        }
        const [migrated, migratedState] = migrationResult as readonly [
          boolean,
          unknown,
        ]
        const currentState = (get() ?? configResult) as S
        let mergedState = options.merge(migratedState as S, currentState)

        // Keys the user wrote while this hydration was pending keep their
        // current value: the stale snapshot must not replace them.
        if (generation.userKeys.size > 0) {
          const preservedState = {
            ...(mergedState as object),
          } as Record<string, unknown>
          for (const key of generation.userKeys) {
            if (key in (currentState as object)) {
              preservedState[key] = (currentState as Record<string, unknown>)[
                key
              ]
            }
          }
          mergedState = preservedState as S
        }

        generation.committed = true
        stateFromStorage = mergedState

        // Assign immediately so synchronous storage is fully hydrated when
        // create() returns; broadcast through the store's batched notification
        // port so subscribers observe the settled commit.
        api.batch(() => {
          set(mergedState as S, true)
        })

        if (migrated) {
          return setItem()
        }
      })
      .then(() => {
        if (!isCurrentGeneration()) {
          return
        }
        finalizeHydration(generation, postRehydrationCallback, { ok: true })
      })
      .then(
        () => undefined,
        (e: unknown) => {
          if (!isCurrentGeneration()) {
            return
          }
          finalizeHydration(generation, postRehydrationCallback, {
            ok: false,
            error: e,
          })
        },
      )
  }

  ;(api as StoreApi<S> & StorePersist<StoreApi<S>, S, unknown>).persist = {
    setOptions: (newOptions) => {
      options = {
        ...options,
        ...newOptions,
      }

      if (newOptions.storage) {
        storage = newOptions.storage
      }
    },
    clearStorage: () => {
      // Revoke any in-flight generation before touching storage so a
      // throwing removeItem still invalidates the active hydration.
      hydrationVersion += 1
      activeGeneration = null
      hasHydrated = false
      storage?.removeItem(options.name)
    },
    getOptions: () => options,
    rehydrate: () => {
      try {
        return Promise.resolve(hydrate())
      } catch (error) {
        return Promise.reject(error)
      }
    },
    hasHydrated: () => hasHydrated,
    onHydrate: (cb) => {
      hydrationListeners.add(cb)

      return () => {
        hydrationListeners.delete(cb)
      }
    },
    onFinishHydration: (cb) => {
      finishHydrationListeners.add(cb)

      return () => {
        finishHydrationListeners.delete(cb)
      }
    },
  }

  if (!options.skipHydration) {
    hydrate()
  }

  return stateFromStorage || configResult
}

type Persist = <
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
  U = T,
>(
  initializer: StateCreator<T, [...Mps, ['zustand/persist', unknown]], Mcs>,
  options: PersistOptions<T, U>,
) => StateCreator<T, Mps, [['zustand/persist', U], ...Mcs]>

declare module '../vanilla' {
  interface StoreMutators<S, A> {
    'zustand/persist': WithPersist<S, A>
  }
}

type Write<T, U> = Omit<T, keyof U> & U

type WithPersist<S, A> = Write<S, StorePersist<S, A, unknown>>

type PersistImpl = <T>(
  storeInitializer: StateCreator<T, [], []>,
  options: PersistOptions<T, T>,
) => StateCreator<T, [], []>

export const persist = persistImpl as unknown as Persist
