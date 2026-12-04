# Slice Patterns

## `getSelectors` for alternate mounting points

```ts
const counterSlice = createSlice({
  name: 'counter',
  initialState: { value: 0 },
  reducers: {},
  selectors: {
    selectValue: (state) => state.value,
  },
})

export const { selectValue } = counterSlice.getSelectors(
  (state: { customCounter: { value: number } }) => state.customCounter,
)
```

Use `getSelectors` when the slice is not mounted at its default `reducerPath`.

## `withLazyLoadedSlices` and `injectInto`

```ts
import { combineSlices, createSlice, type WithSlice } from '@reduxjs/toolkit'

const staticSlice = createSlice({
  name: 'static',
  initialState: { ready: true },
  reducers: {},
})

export interface LazyLoadedSlices {}

export const rootReducer =
  combineSlices(staticSlice).withLazyLoadedSlices<LazyLoadedSlices>()

const lazySlice = createSlice({
  name: 'lazy',
  initialState: { value: 0 },
  reducers: {
    increment(state) {
      state.value += 1
    },
  },
})

declare module '../rootReducer' {
  export interface LazyLoadedSlices extends WithSlice<typeof lazySlice> {}
}

export const injectedLazySlice = lazySlice.injectInto(rootReducer)
```

This keeps RootState types aware of reducers that will be injected later.

## SSR-safe per-request injection (`createRequestInjection`)

`combineSlices(...).inject` and a module-level `createDynamicMiddleware()` share
one mutable registry across every store that uses them. In SSR, requests that
reuse a store (or share the root reducer / dynamic middleware instance) can let
a late route injection affect another request's rendered tree.

For route-based lazy injection on the server, use `createScopedStore` (one store
per request) or `createRequestInjection` with the stable `reducer` /
`middleware` bridges wired into `configureStore`:

```ts
const { store, beginRequest } = createScopedStore({
  reducers: { shell: shellSlice.reducer },
})

const request = beginRequest() // a store-bound request generation
await request.injectModule(() => import('./routes/home'), { key: 'home' })
const result = await request.commit() // validate all, then atomically switch
if (!result.committed) {
  // explicit degradation via result.degradation; render a fallback
}
// render <Provider store={store}>...
await request.end() // abort pending loads, release subscriptions, restore base
```

Each generation owns private reducer/middleware sets seeded only from the static
config; repeated injection of the same slice reference, middleware reference, or
module key is idempotent; `end()` cancels unresolved module loads and runs
tracked disposers. The legacy `injectInto` / `createDynamicMiddleware` APIs
remain valid for browser SPAs and coexist with the scoped bridges.

## Selector caveat

If a selector depends on caller-specific arguments and must be memoized per caller, prefer a selector factory outside `createSlice.selectors`. `createSlice.selectors` gives you one selector instance, not a selector factory.
