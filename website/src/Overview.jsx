import { useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import {
  Atom,
  Layers,
  Globe,
  Activity,
  Terminal,
  Check,
  Minus,
  ChevronRight,
} from "lucide-react";

const layers = [
  [
    Atom,
    "React components",
    "Trace a field to its owner and open the JSX that renders it.",
    "rnbox owners --test-id title",
    "Editor → TextInput",
    "src/Editor.tsx:101",
  ],
  [
    Layers,
    "Native views",
    "Find the mounted view by test ID and check which controls are present together.",
    "rnbox inspect --json",
    "ScrollView",
    "title     notes     save",
  ],
  [
    Globe,
    "Network",
    "Read masked startup requests and verified caller frames. Check live XHR and fetch coverage. Native clients and WebSockets may be missing.",
    "rnbox network list --json",
    "PATCH     503",
    "PATCH     200",
  ],
  [
    Terminal,
    "Errors & logs",
    "Read JavaScript exceptions and console output from the running app. Use the journal cursor to isolate new entries.",
    "rnbox errors --json",
    "Error",
    "Missing task ID",
  ],
  [
    Activity,
    "React profiler",
    "Record an interaction with profile start and profile stop. Look for repeated commits and check for dropped samples.",
    "rnbox profile read --json",
    "React commits",
    "Editor     • • • • •",
  ],
];

function Explorer() {
  const [active, setActive] = useState(0);
  const reduced = useReducedMotion();
  return (
    <section className="block explorer" id="inside">
      <div>
        <h2>Explore the layers.</h2>
        <p>Select a layer to see the command your agent uses.</p>
        <div className="layerList">
          {layers.map(([Icon, name, copy, cmd], i) => (
            <div key={name}>
              <button
                aria-expanded={active === i}
                aria-controls={"detail" + i}
                onClick={() => setActive(i)}
              >
                <Icon size={20} />
                {name}
                <ChevronRight size={17} />
              </button>
              <div id={"detail" + i} hidden={active !== i}>
                <p>{copy}</p>
                <code>{cmd}</code>
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="exploded">
        <div className="plates" aria-hidden="true">
          {layers.map(([Icon, name, , , a, b], i) => {
            const selected = i === active;
            // Keep the physical stacking order. Open one full projected tile
            // above the selection and compress its neighbors.
            const lifted = i < active;
            const y =
              i * 13 +
              (lifted ? -8 : active === 0 ? 0 : 10) +
              (i > active ? 4 : 0);
            return (
              <motion.div
                className={"sheet" + (selected ? " selected" : "")}
                key={name}
                initial={reduced ? false : { transform: "translateY(40%)" }}
                whileInView={{
                  transform: `translate(${lifted ? -4 : selected ? 3 : 0}%, ${y}%)`,
                }}
                viewport={{ once: true, amount: 0.1 }}
                transition={{
                  duration: reduced ? 0 : 0.54,
                  ease: [0.23, 1, 0.32, 1],
                }}
                style={{ zIndex: layers.length - i }}
              >
                <div className="surface" onClick={() => setActive(i)}>
                  <span>
                    <Icon size={23} />
                    {name}
                  </span>
                  <strong>{a}</strong>
                  <code>{b}</code>
                </div>
              </motion.div>
            );
          })}
        </div>
        <small>Illustrative output</small>
      </div>
    </section>
  );
}

const rows = [
  ["Pixels and alignment", "Screenshot", "Compare screenshots"],
  ["Labels and roles", "Accessibility tree", "Accessibility audit"],
  ["React owner of a native view", null, "inspect · owners"],
  ["Masked requests and responses", null, "network"],
  ["JS exceptions and console output", null, "errors · logs"],
  ["React commits", null, "profile"],
];
function Compare() {
  return (
    <section className="block compare">
      <h2>No DevTools window required.</h2>
      <p>
        Keep your visual checks. Give your agent runtime data for the questions
        a screenshot can’t answer.
      </p>
      <table>
        <thead>
          <tr>
            <th>What to check</th>
            <th>Device tools</th>
            <th>RNBox workflow</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, screen, cli]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{screen || <Minus size={16} aria-label="Unavailable" />}</td>
              <td>{screen ? cli : <code>{cli}</code>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Device tools here mean screenshots and the accessibility tree.
        Programmatic presses call app handlers. Test physical taps, keyboards
        and system dialogs on a device or simulator.
      </p>
    </section>
  );
}

const snippets = {
  CLI: `rnbox status --json
rnbox inspect --json
rnbox owners --test-id title
rnbox wait --test-id discard`,
  TypeScript: `import { connect } from 'rnbox';

const app = await connect();
try {
  console.log(await app.status());
  console.log(await app.inspect());
  console.log(await app.owners({ testID: 'title' }));
  await app.wait({ testID: 'discard' });
} finally {
  await app.close();
}`,
};
function Embedded() {
  const [language, choose] = useState("CLI");
  return (
    <section className="block embedded">
      <div>
        <h2>Keep your existing app.</h2>
        <p>
          Embedded adds a bridge to your Debug build. Your app keeps its
          runtime, native modules and storage.
        </p>
        <ul>
          {[
            "Use local Metro with a bare React Native or Expo development build.",
            "Check live capabilities before running commands.",
            "Verify the bridge is absent from Release.",
          ].map((line) => (
            <li key={line}>
              <Check size={18} />
              {line}
            </li>
          ))}
        </ul>
      </div>
      <div className="sample">
        <div>
          {Object.keys(snippets).map((key) => (
            <button
              key={key}
              aria-pressed={key === language}
              onClick={() => choose(key)}
            >
              {key}
            </button>
          ))}
        </div>
        <pre>
          <code>{snippets[language]}</code>
        </pre>
        <small>Relay example · open an edited draft first</small>
      </div>
    </section>
  );
}
export default function Overview() {
  return (
    <>
      <Explorer />
      <Compare />
      <Embedded />
    </>
  );
}
