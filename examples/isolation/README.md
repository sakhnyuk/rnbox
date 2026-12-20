# Check session AsyncStorage on Android and iOS

Use two disposable checkouts of the external Relay app and a host with isolated AsyncStorage 2.2.0. Run separately on each platform. The probe replaces the JS entry point only in temporary copies. It needs no Relay API.

## Prepare copies

From the built RNBox checkout set pilot to your Relay repository. Keep copies for the entire check. Stop on any command failure.

```sh
pilot="$HOME/Code/rnbox-pilot"
copies="$(mktemp -d)"
for role in A B; do
  mkdir "$copies/$role"
  git -C "$pilot" archive HEAD | tar -x -C "$copies/$role"
  (cd "$copies/$role" && npm ci)
  cp examples/isolation/index.js examples/isolation/probe.js "$copies/$role/"
  printf '{"role":"%s"}\n' "$role" > "$copies/$role/role.json"
done
```

## Verify isolation

Connect a dedicated compatible [host](../../docs/SESSIONS.md) and run

```sh
./bin/rnbox session create A --project "$copies/A" --require-isolated asyncStorage
./bin/rnbox wait A --text 'A fresh'
./bin/rnbox session create B --project "$copies/B" --require-isolated asyncStorage
./bin/rnbox wait B --text 'B fresh'

./bin/rnbox session reset A
./bin/rnbox wait A --text 'A restored and cleared'
./bin/rnbox session reset B
./bin/rnbox wait B --text 'B restored'

./bin/rnbox session destroy A
./bin/rnbox session create A --project "$copies/A" --require-isolated asyncStorage
./bin/rnbox wait A --text 'A fresh'
./bin/rnbox session reset B
./bin/rnbox wait B --text 'B restored'
./bin/rnbox stop
```

After reset A checks its previous data, clears its own storage and leaves a destroy-me marker. Recreating A under the same name should show A fresh. Both B resets should restore B's data after A changes. The probe checks for foreign markers before writing.

Reconnect to a fresh server and repeat the first four commands. Expect A fresh and B fresh. Repeat after terminating and reconnecting the host. Stop your server and remove only the temporary directory identified by `"$copies"`.
