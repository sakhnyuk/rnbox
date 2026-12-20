import { useState, useEffect, useRef, useLayoutEffect } from "react";
import { motion, useReducedMotion } from "motion/react";
import {
  Pause,
  Play,
  RotateCcw,
  Terminal,
  Check,
  ChevronLeft,
  Signal,
  Wifi,
  BatteryFull,
  CircleAlert,
  FileCode2,
  RefreshCw,
  CheckCheck,
  Scan,
  SquarePen,
  Layers,
  Atom,
  Globe,
  Server,
  Smartphone,
  Activity,
} from "lucide-react";
import {
  characterMs,
  verify,
  inspect,
  network,
  performanceDemo,
} from "./session.js";

function TreeLayers() {
  return (
    <>
      <div className="layer back diagram components">
        <h3>
          <Atom size={19} /> React tree
        </h3>
        <div className="parentNode">Editor</div>
        <div className="treeTarget">
          TextInput
          <i />
        </div>
        <div className="prop">testID="title"</div>
      </div>
      <div className="layer middle diagram views">
        <h3>
          <Layers size={18} /> Native tree
        </h3>
        <div className="outline">
          <span>ScrollView</span>
          <div className="treeTarget">
            title
            <i />
          </div>
          <div className="sibling">notes</div>
        </div>
      </div>
    </>
  );
}

const responseInfo = {
  failedRequest: [503, "Service Unavailable"],
  previousRequest: [503, "Service Unavailable"],
  savedRequest: [200, "OK"],
};

function NetworkScreen({ request }) {
  const { status, progress } = request;
  const busy = status === "pending";

  const failed = status === "failed";
  const saved = status === "saved";
  return (
    <>
      <div className="bar">
        <ChevronLeft size={17} />
        Tasks
        <b className={busy && progress < 0.22 ? "pressed" : ""}>
          {busy ? "Saving…" : failed ? "Retry" : saved ? "Done" : "Save"}
        </b>
      </div>
      <strong>{saved ? "Tasks" : "Edit task"}</strong>
      <div className="field">Prepare demo</div>
      <div className="bodytext">
        {failed
          ? "Couldn’t save. Try again."
          : saved
            ? "Changes saved"
            : "Record a walkthrough"}
      </div>
    </>
  );
}

function NetworkLayer({ request, reduced }) {
  const { status, retry, progress } = request;
  const packetPosition = reduced ? 50 : 100 * (1 - Math.abs(2 * progress - 1));
  const attempts = retry
    ? ["failed", status]
    : status === "ready"
      ? []
      : [status];
  return (
    <>
      <div className="layer back" />
      <div className="layer middle diagram xhr">
        <h3>
          <Globe size={19} /> XHR log
        </h3>
        <div className="route">
          <Smartphone size={16} />
          <span>
            <em style={{ transform: "translateX(" + packetPosition + "%)" }} />
          </span>
          <Server size={16} />
        </div>
        {attempts.map((state, index) => (
          <div key={index} className={"exchange " + state}>
            <small>0{index + 1}</small>
            <span>PATCH</span>
            <b>{state === "pending" ? "…" : state === "failed" ? 503 : 200}</b>
            <i />
          </div>
        ))}
      </div>
    </>
  );
}

function CommitTrack({ label, track }) {
  return (
    <div className="commitTrack">
      <div>
        {label}
        <b>{track.marks.length}</b>
      </div>
      <div className="commitAxis">
        <span style={{ transform: `scaleX(${track.progress})` }} />
        {track.marks.map((position) => (
          <i key={position} style={{ left: position * 100 + "%" }} />
        ))}
      </div>
      <i className="anchor" />
    </div>
  );
}

function ProfileLayer({ profile, reduced }) {
  const { before, after, fresh, recording } = profile;
  const current = fresh ? after : before;
  return (
    <>
      <div className="layer back" />
      <div className="layer middle diagram profiler">
        <h3>
          <Activity size={19} /> React commits
        </h3>
        <div
          className={
            "componentRow" + (!reduced && current.pulse ? " pulse" : "")
          }
        >
          <Atom size={16} /> Editor
          <small>{recording ? "REC" : "Done"}</small>
        </div>
        <CommitTrack label="Before" track={before} />
        {fresh && <CommitTrack label="After" track={after} />}
      </div>
    </>
  );
}

function Device({ time, screenAt, reduced }) {
  const { focus, entered, reset, inspecting, layer, request, profile } =
    screenAt(time);
  return (
    <div
      className={"scene " + (inspecting ? "expanded" : "")}
      data-layer={layer}
      data-reduced={reduced || undefined}
      aria-hidden="true"
    >
      <div className="stack">
        {profile ? (
          <ProfileLayer profile={profile} reduced={reduced} />
        ) : request ? (
          <NetworkLayer request={request} reduced={reduced} />
        ) : layer ? (
          <TreeLayers />
        ) : (
          <>
            <div className="layer back">
              <div />
              <div />
              <div />
            </div>
            <div className="layer middle">
              <div />
              <div />
              <div />
            </div>
          </>
        )}
        <div className={"layer phone " + focus}>
          <div className="status">
            9:41
            <span />
            <Signal size={14} />
            <Wifi size={14} />
            <BatteryFull size={18} />
          </div>
          {request ? (
            <NetworkScreen request={request} />
          ) : (
            <>
              <div className="bar">
                <ChevronLeft size={17} /> Drafts <b>Save</b>
              </div>
              <strong>New draft</strong>
              <div className="field">
                {entered ? "My draft" : "Title"}
                <i />
              </div>
              <div className="bodytext">
                <SquarePen size={14} /> Add notes…
              </div>
              {reset && <div className="reset">Reset changes</div>}
              {focus === "missing" && (
                <div className="absent">Reset missing</div>
              )}
              {focus === "refresh" && (
                <div className="refreshed">Fast Refresh</div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const icons = {
  baseline: Activity,
  retest: Activity,
  node: Scan,
  ok: Check,
  error: CircleAlert,
  file: FileCode2,
  refresh: RefreshCw,
  summary: CheckCheck,
};
function Line({ event, time, reduced }) {
  const [at, type, text] = event;
  const Icon = icons[type];
  const typed =
    reduced || at === 0
      ? text
      : text.slice(0, Math.floor((time - at) / characterMs));
  return (
    <motion.div
      className={"line " + type}
      initial={reduced || !at ? false : { opacity: 0, y: 3 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.16, ease: [0.23, 1, 0.32, 1] }}
    >
      {Icon && <Icon size={15} />}
      {responseInfo[type] ? (
        <span className="response">
          <Globe size={15} />
          {text}
          <b>{responseInfo[type][0]}</b>
          {responseInfo[type][1]}
        </span>
      ) : type === "cmd" ? (
        <code>
          <i>$</i> <b>rnbox</b> {typed}
          {typed !== text && <span className="cursor" />}
        </code>
      ) : type === "jsx" ? (
        <span>
          {text} <strong>src/Editor.tsx:101</strong>
        </span>
      ) : (
        text
      )}
    </motion.div>
  );
}

function Transcript({ time, reduced, scenario: { events, task, caption } }) {
  const history = useRef(null);
  const rows = events.filter(([at]) => at <= time);
  const [at, type] = rows.at(-1);
  const typing = type === "cmd" && time - at < 950;
  useLayoutEffect(() => {
    const el = history.current;
    const follow = () =>
      el.scrollTo({
        top: el.scrollHeight,
        behavior: reduced || typing ? "instant" : "smooth",
      });
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(el.firstChild);
    return () => observer.disconnect();
  }, [at, reduced, typing]);
  return (
    <div className="console">
      <div className="top">
        <Terminal size={18} /> Agent terminal{" "}
        <small>{caption ?? "Relay · Simulation"}</small>
      </div>
      <div className="task">{task}</div>
      <div
        className="history"
        ref={history}
        tabIndex={0}
        aria-label="Command history"
        role="region"
      >
        <div className="output">
          {rows.map((event) => (
            <Line key={event[0]} event={event} time={time} reduced={reduced} />
          ))}
        </div>
      </div>
    </div>
  );
}

function Connection({ stage, reduced, layer }) {
  const [path, setPath] = useState("");
  useLayoutEffect(() => {
    const root = stage.current;
    const anchors = {
      react: ".components .treeTarget i",
      phone: ".field i",
      previousRequest: ".exchange.failed i",
      savedRequest: ".exchange:last-child i",
      failedRequest: ".exchange:last-child i",
      baseline: ".commitTrack .anchor",
      retest: ".commitTrack:last-child .anchor",
    };
    const input = root.querySelector(anchors[layer]);
    const line = root.querySelector(
      layer === "react" || layer === "phone" ? ".jsx" : ".line." + layer,
    );
    const history = root.querySelector(".history");
    function measure() {
      const box = root.getBoundingClientRect();
      const point = input.getBoundingClientRect();
      const row = line.getBoundingClientRect();
      const clip = history.getBoundingClientRect();
      const x = point.left - box.left,
        y = point.top - box.top;
      const end = row.left - box.left - 6,
        baseline = row.top - box.top + row.height / 2;
      const visible = row.bottom <= clip.bottom + 1 && row.top >= clip.top;
      setPath(
        visible && end > x
          ? `M${x} ${y} C${x + 60} ${y} ${end - 60} ${baseline} ${end} ${baseline}`
          : "",
      );
    }
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(line);
    history.addEventListener("scroll", measure);
    // The device moves in 3D as its layers close. ResizeObserver alone misses transforms.
    let frame;
    const until = performance.now() + (reduced ? 0 : 850);
    function follow() {
      measure();
      if (performance.now() < until) frame = requestAnimationFrame(follow);
    }
    follow();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      history.removeEventListener("scroll", measure);
    };
  }, [stage, layer, reduced]);
  return (
    <svg className={"wire " + (layer === "phone" ? "fieldLink" : layer)} aria-hidden="true">
      <motion.path
        d={path}
        initial={reduced ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 0.4 }}
      />
    </svg>
  );
}

function clock(time) {
  return "0:" + String(Math.floor(time / 1000)).padStart(2, "0");
}

const scenarios = [inspect, network, verify, performanceDemo];
const scenarioIcons = {
  Inspect: Layers,
  Network: Globe,
  Verify: CheckCheck,
  Performance: Activity,
};

export default function Demo({ run, suspended }) {
  const [scenario, select] = useState(inspect);
  useEffect(() => {
    const name = new URLSearchParams(window.location.search).get("demo");
    if (!name) return;
    select(
      scenarios.find((item) => item.name.toLowerCase() === name) ?? inspect,
    );
  }, []);
  return (
    <section id="demo" aria-label="Relay walkthroughs">
      <div className="stories" role="group" aria-label="Demo scenario">
        {scenarios.map((item) => {
          const Icon = scenarioIcons[item.name];
          return (
            <button
              key={item.name}
              aria-pressed={scenario === item}
              onClick={() => select(item)}
            >
              <Icon size={16} />
              {item.name}
            </button>
          );
        })}
      </div>
      <Player
        key={scenario.name + run}
        scenario={scenario}
        run={run}
        suspended={suspended}
      />
    </section>
  );
}

function Player({ run, suspended, scenario }) {
  const { duration, chapters, screenAt, linkAt } = scenario;
  const stage = useRef(null);
  const [time, seek] = useState(0);
  const [playing, play] = useState(false);
  const [visible, show] = useState(false);
  const reduced = useReducedMotion();
  const finished = time >= duration;
  const linkedLayer = linkAt(time);
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => show(entry.isIntersecting),
      { threshold: 0.4 },
    );
    observer.observe(stage.current);
    const auto = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    play(run > 0 || auto);
    if (!auto && !run) seek(scenario.previewTime);
    return () => observer.disconnect();
  }, [run, scenario]);
  useEffect(() => {
    if (!playing || !visible || suspended || finished) return;
    let last = performance.now();
    const tick = setInterval(() => {
      const now = performance.now();
      const elapsed = Math.min(now - last, 100);
      last = now;
      if (!document.hidden) seek((t) => Math.min(duration, t + elapsed));
    }, 40);
    return () => clearInterval(tick);
  }, [playing, visible, suspended, finished]);
  const Control = finished ? RotateCcw : playing ? Pause : Play;
  const active = chapters.findLastIndex(([start]) => time >= start);
  return (
    <>
      <div ref={stage} className="stage">
        <Device time={time} screenAt={screenAt} reduced={reduced} />
        <Transcript time={time} reduced={reduced} scenario={scenario} />
        {linkedLayer === "savedRequest" && (
          <Connection layer="previousRequest" stage={stage} reduced={reduced} />
        )}
        {linkedLayer && (
          <Connection layer={linkedLayer} stage={stage} reduced={reduced} />
        )}
      </div>
      <div className="timeline">
        <div style={{ transform: "scaleX(" + time / duration + ")" }} />
        <input
          aria-label="Playback position"
          aria-valuetext={clock(time)}
          type="range"
          min="0"
          max={duration}
          step="100"
          value={Math.round(time / 100) * 100}
          onChange={(e) => {
            play(false);
            seek(e.target.valueAsNumber);
          }}
        />
      </div>
      <div className="controls">
        <button
          aria-label={finished ? "Replay" : playing ? "Pause" : "Play"}
          onClick={() => {
            if (finished) seek(0);
            play(finished || !playing);
          }}
        >
          <Control size={17} />
        </button>
        {chapters.map(([start, label], index) => (
          <button
            key={label}
            aria-pressed={index === active}
            onClick={() => {
              seek(start);
              play(true);
            }}
          >
            <span>0{index + 1}</span>
            {label}
          </button>
        ))}
        <small>
          {clock(time)} / {clock(duration)}
        </small>
      </div>
    </>
  );
}
