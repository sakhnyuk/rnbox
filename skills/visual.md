# Capture and compare screens

Capture requires Hosted. File comparison runs locally without a target. Use the trusted CLI, synthetic data and a private output directory. Images and metadata can contain sensitive information.

Check `rnbox session list --json`, confirm your session address and inspect `rnbox inspect A --json`. Show your session with `rnbox show A`. Respect WINDOW_BUSY. Wait for the expected UI state before collecting a frame.

```sh
rnbox screenshot A --wait stable --out before.png --json
rnbox screenshot A --test-id create --out button.png --json
```

Review the image, capture source, bounds, dimensions and stability. Stable pixels alone cannot confirm correct app state. System UI, separate surfaces and overlays may be missing. For a crop use a unique testID or `--ref` with the full current JSON reference. After Fast Refresh, STALE_REF or STALE_TREE, verify the address, show the target and inspect again. Use a full frame if bounds are unreliable.

## Review a change

Approve the baseline manually. Capture after.png under the same data, platform, source, theme, scale and dimensions. Keep metadata beside the images.

```sh
rnbox diff before.png after.png --out changes.png --json
rnbox diff before.png after.png --out reviewed.png --threshold 2 --max-diff-pixels 1 --mask '[{"x":0,"y":0,"width":1,"height":1}]' --json
```

The default compares every RGBA channel. The second example masks the upper left pixel and allows one pixel with a channel difference above 2 out of 255. Justify tolerances. Keep masks inside the PNG and leave part of the image unmasked. The original still contains masked data.

Check match and differentPixels. Red marks differences and blue marks masks. Exit codes are 0 for a match, 1 above tolerance and 2 for errors. Recapture compatible regions on INCOMPATIBLE_IMAGES and check file pairs on INVALID_METADATA. Never replace the baseline automatically.
