import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, Copy, X } from "lucide-react";
import Overview from "./Overview.jsx";
import { tasks, buildPrompt } from "./prompt.js";
import Demo from "./Demo.jsx";

export default function Landing({ prompt: template }) {
  const [options, configure] = useState({
    task: "UI",
    path: "",
    consent: false,
  });
  const prompt = buildPrompt(template, options);
  function update(change) {
    configure((prev) => ({ ...prev, ...change }));
    setFeedback("");
  }
  const invalid = !!options.path.trim() && !options.path.trim().startsWith("/");
  const [run, setRun] = useState(0);
  const [modal, setModal] = useState(false);
  const dialog = useRef(null);
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (feedback !== "Copied") return;
    const timeout = setTimeout(() => setFeedback(""), 2400);
    return () => clearTimeout(timeout);
  }, [feedback]);
  async function copy() {
    if (invalid) {
      document.getElementById("sourcePath").focus();
      return;
    }
    try {
      await navigator.clipboard.writeText(prompt);
      setFeedback("Copied");
    } catch {
      setFeedback("Select and copy the prompt below.");
      if (!dialog.current.open) dialog.current.showModal();
      setModal(true);
      dialog.current.querySelector("textarea").select();
    }
  }
  const copied = feedback === "Copied";
  const Icon = copied ? Check : Copy;
  return (
    <>
      <header id="home">
        <a className="brand" href="#home">
          <svg
            width="34"
            height="36"
            viewBox="0 0 34 36"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M17 1 33 9 17 17 1 9Z M1 13 17 21 33 13V19L17 27 1 19Z M1 23 17 31 33 23V28L17 36 1 28Z" />
          </svg>
          RNBox
        </a>
        <a href="#demo" onClick={() => setRun((n) => n + 1)}>Demo</a>
        <a href="#inside">Features</a>
        <a href="/docs/">Docs</a>
        <a href="https://github.com/sakhnyuk/rnbox">GitHub</a>
      </header>
      <main>
        <h1>
          Let your agent see inside
          <br />
          <em>your React Native app.</em>
        </h1>
        <p>
          Inspect React and native trees, trace XHR requests,
          <br className="wide" /> and verify fixes without opening DevTools.
        </p>
        <div className="actions">
          <button className="primary" onClick={copy} aria-live="polite">
            <Icon size={17} />
            {copied ? "Prompt copied" : "Copy install prompt"}
          </button>
          <a href="/docs/">
            Explore the docs <ArrowRight size={16} />
          </a>
        </div>
        <Demo run={run} suspended={modal} />
        <Overview />
        <section className="block setup" id="install">
          <div>
            <h2>Set up your agent.</h2>
            <p>
              Choose a task and paste the prompt into your coding agent in a
              trusted React Native or Expo Router project. Your agent installs RNBox
              from npm outside the app and checks the Debug build.
            </p>
            <p>
              Use Node 26 and npm 11.{" "}
              <a href="/docs/compatibility/">Check compatibility</a>
            </p>
          </div>
          <div className="builder">
            <fieldset>
              <legend>What should your agent do?</legend>
              {Object.keys(tasks).map((task) => (
                <button
                  key={task}
                  aria-pressed={options.task === task}
                  onClick={() => update({ task })}
                >
                  {task}
                </button>
              ))}
            </fieldset>
            <label htmlFor="sourcePath">Existing RNBox path (optional)</label>
            <input
              id="sourcePath"
              value={options.path}
              onChange={(e) => update({ path: e.target.value })}
              placeholder="/Users/you/.rnbox-tools/0.2.0/node_modules/rnbox"
              autoComplete="off"
              aria-invalid={!!invalid}
              aria-describedby="pathHelp"
            />
            <small id="pathHelp">
              {invalid
                ? "Use an absolute path starting with /."
                : "Leave blank to use npm or your configured RNBOX_SOURCE."}
            </small>
            <label className="authorize">
              <input
                type="checkbox"
                checked={options.consent}
                onChange={(e) => update({ consent: e.target.checked })}
              />
              Allow reading ordinary text in this synthetic test project.
            </label>
            <div className="installActions">
              <button
                className="primary"
                disabled={!!invalid}
                onClick={copy}
                aria-live="polite"
              >
                <Icon size={17} />
                {copied ? "Prompt copied" : "Copy install prompt"}
              </button>
              <button
                disabled={!!invalid}
                onClick={() => {
                  setFeedback("");
                  dialog.current.showModal();
                  setModal(true);
                }}
              >
                Preview prompt
              </button>
            </div>
          </div>
        </section>
        <footer>
          <b>RNBox</b>
          <a href="#demo" onClick={() => setRun((n) => n + 1)}>Demo</a>
          <a href="#inside">Features</a>
          <a href="/docs/">Docs</a>
          <a href="#install">Setup</a>
          <a href="#home">Back to top ↑</a>
        </footer>
      </main>
      <dialog
        ref={dialog}
        aria-label="Install RNBox"
        onClose={() => setModal(false)}
      >
        <button
          className="close"
          aria-label="Close"
          onClick={() => dialog.current.close()}
        >
          <X />
        </button>
        <h2>Install RNBox</h2>
        <p>
          Paste this prompt into your agent in a React Native or Expo Router project. The
          bridge runs in Debug only.
        </p>
        <textarea
          lang="en"
          aria-label="Installation prompt"
          readOnly
          value={prompt}
        />
        <button className="primary" onClick={copy}>
          <Icon size={17} />
          Copy install prompt
        </button>
        <output>{feedback}</output>
      </dialog>
    </>
  );
}
