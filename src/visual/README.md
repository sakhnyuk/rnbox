# Visual checks

Run with the trusted CLI and a Hosted session named profile. Use synthetic data and a private output directory.

```sh
rnbox screenshot profile --out before.png
rnbox screenshot profile --test-id header --out header.png
# After changing the screen
rnbox screenshot profile --out after.png
rnbox diff before.png after.png --out changes.png --json
```

Keep the PNG and metadata together. Check capture source, frame stability, bounds, scale and owner. A crop requires a unique mounted node. Inspect again after a stale reference. Check the full screen if the native bounds are unreliable.

## Compare images

Use the same platform, source, theme, dimensions and app state. Review the baseline manually.

```sh
rnbox diff before.png after.png --out reviewed.png \
  --mask '[{"x":20,"y":10,"width":60,"height":24}]' \
  --threshold 2 --max-diff-pixels 10
```

By default every RGBA difference counts. Masks use PNG pixels and leave the original image intact. Differences appear red and masks blue. Exit codes are 0 within tolerance, 1 above tolerance and 2 on error. See [comparison examples](../../skills/visual.md).

## Interactive panel

Run `rnbox panel` in an interactive terminal. For automation use `rnbox session list --json`. The panel polls the list every two seconds. Route information reflects the last observation. Reselect after a generation change or disconnect.

| Key | Action |
| --- | --- |
| Up / Down | Select a session |
| Enter | Show it if the window is free or unpinned |
| p | Show and pin, or unpin the selected owner |
| h | Hide the selected session |
| i twice | Inspect explicitly and refresh the route and references |
| r | Refresh the list |
| q or Ctrl+C | Exit without changing the window |

To switch away from a pinned session select its owner and press p first.
