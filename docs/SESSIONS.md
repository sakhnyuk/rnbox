# Hosted sessions

[Build and start a host](BUILD.md) first. Run from the RNBox root with `APP` pointing to your project. Start required app services separately.

```sh
./bin/rnbox session create A --project "$APP" --json
./bin/rnbox session list --json
./bin/rnbox inspect A --json
./bin/rnbox show A
```

## Addressing and lifetime

The server outlives each CLI invocation. A new host replaces the previous run. Use separate private absolute `RNBOX_HOME` directories for simultaneous Android and iOS servers. All clients of one server must share the same home. The default socket directory is `$HOME/.rnbox/run`. Long paths use a private directory under /tmp.

A name always resolves to the current session. For delayed commands use the address returned by create or list, for example `./bin/rnbox inspect --host-run-id "$RUN" --session-id "$ID" --generation "$GEN" --json`. Reset invalidates the previous generation with STALE_SESSION.

Create and reset default to 60 seconds and other session operations to 10 seconds. Override with `--timeout-ms`. An unknown outcome may mean a command ran. Verify before retrying. Disconnect releases sessions. Reconnect with a fresh registry.

## Projects and Fast Refresh

Create checks the native build key before assigning Metro. A mismatch leaves running sessions intact. Two sessions using the same project receive the same edits. For independent edits create B with `./bin/rnbox session create B --project "$APP_B" --json` using another worktree with dependencies installed and the same native build key. Verify edits in both trees.

Use `./bin/rnbox show B --switch` to switch the shared window with permission. Hidden sessions remain inspectable. See [inspection and screenshots](INSPECTION.md).

## Resource isolation

Check host.resources before relying on isolation. The process, network, cookies, files and linked MMKV are shared. Only the session AsyncStorage adapter provides verified isolation. Use synthetic data. Independent accounts are unsupported.

The following examples assume A is initially free. The second command deliberately requests an unsupported guarantee and should fail before reset.

```sh
./bin/rnbox session create A --project "$APP" --require-isolated asyncStorage --json
./bin/rnbox session reset A --require-isolated asyncStorage,mmkv --json
```

Only isolated satisfies a required resource. Check error.resources on UNSUPPORTED. Reset preserves the session AsyncStorage snapshot. Destroy discards it. See the [isolation check](../examples/isolation/README.md).

## Manual connection

For an already installed host, start a server without a platform.

```sh
./bin/rnbox start --json
```

Open its private connectUrl on the emulator or simulator. Wait for the expected platform in the host record. Set APP_A and APP_B to compatible project paths. This example assumes a dedicated server.

```sh
./bin/rnbox session list --json
./bin/rnbox session create A --project "$APP_A" --json
./bin/rnbox session create B --project "$APP_B" --json
./bin/rnbox inspect A --json
./bin/rnbox inspect B --json
./bin/rnbox show A
./bin/rnbox hide A
./bin/rnbox show B
./bin/rnbox session reset A
./bin/rnbox session destroy A
./bin/rnbox session list --json
./bin/rnbox stop
```

Destroy only your sessions. Stop shuts down the entire server and its Metro processes. Stop any separately launched app services yourself.
