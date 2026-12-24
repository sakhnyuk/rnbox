# React inspection

The [Metro integration](metro.cjs) loads development instrumentation for the selected runtime. The [Embedded bootstrap](embedded-bootstrap.cjs) installs Debug observers at startup. Verify live capabilities before reading any stream. The [Babel transform](babel.cjs) provides JSX source metadata where available.

## From view to source

Inspect a mounted native node by unique testID. Use its current Fabric tag to locate the associated React work and owner chain. Inspect the component name and available source coordinates in the active checkout. A component can render multiple views. Reload and Fast Refresh may invalidate the mapping. Inspect again before reusing a reference.

## Interpret observations

Profile a bounded interaction and verify its effect independently. Commit counts describe observed React work. Missing samples can hide component activity. XHR includes fetch when implemented over XHR. Check native clients independently. See [debugging](../../packages/client/skills/debug.md), [profiling](../../packages/performance/skills/performance.md) and [XHR details](../../packages/client/skills/network.md).

## JS and Metro diagnostics

Compare the runtime and bundle version before resolving stack locations. Use the matching Metro source map. Treat dropped events and missing coverage as gaps. After a render error, confirm that the update applied and a newer render succeeded. Keep application output private.
