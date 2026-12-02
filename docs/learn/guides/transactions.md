---
title: Transactions across stores
nav: 21
---

When one operation has to update several stores (or one store in several
steps) and a later step can fail, `transact` keeps every participating store
consistent: either all changes commit together or every store is restored to
the state it had before the transaction.

## Basic usage

`transact` is exported from both `zustand` and `zustand/vanilla`.

```ts
import { createStore, transact } from 'zustand/vanilla'

const accountStore = createStore<{ balance: number }>()(() => ({ balance: 100 }))
const ledgerStore = createStore<{ entries: number[] }>()(() => ({ entries: [] }))

function transfer(amount: number) {
  transact(() => {
    accountStore.setState((state) => ({ balance: state.balance - amount }))
    ledgerStore.setState((state) => ({ entries: [...state.entries, amount] }))
    if (accountStore.getState().balance < 0) {
      // Both stores are restored to their pre-transaction state.
      throw new Error('insufficient funds')
    }
  })
}
```

## Immediate visibility

Writes are not buffered. Every `setState` takes effect at once, so validation
logic, the `immer` middleware's `produce` and the `persist` middleware's
`partialize` all read the live state through `get()`. Change notifications are
still delivered per update while the transaction runs; an internal
`pending`/`flushing` state machine keeps them ordered, including updates made
reentrantly from a listener.

## Nested transactions

A `transact` call inside another one does not start a new transaction. It joins
the outermost transaction, and only that outer transaction decides whether to
commit or roll back.

```ts
transact(() => {
  storeA.setState({ value: 1 })
  transact(() => {
    storeB.setState({ value: 2 })
  })
  // Throwing here rolls back both stores.
})
```

## Rollback

On failure each store is restored with a full replace rather than a shallow
merge, so keys deleted during the transaction do not reappear and stale keys do
not survive. Subscribers receive a final rollback notification with the
restored state. When `subscribeWithSelector` is used, this notification
bypasses the `equalityFn` guard, guaranteeing the subscriber re-fires even when
the restored slice would otherwise compare equal to an intermediate value.

## Persistence

Stores wrapped with the `persist` middleware are not written to storage while
a transaction is active. Instead each participating store writes once at the
commit point, computed from the final committed state. If any write fails, the
whole transaction rolls back. Outside a transaction the historical behavior is
unchanged and every update is persisted immediately.

## Asynchronous transactions

If the callback returns a thenable, `transact` returns a promise that awaits it
and only then runs the commit phase. A rejection rolls every store back, which
also covers async persist storages.

```ts
await transact(async () => {
  store.getState().submit()
  await api.save(store.getState())
})
```
