/** Each type's row and "How it works" card in the project set-up (plugin API 1.19.0). */
import type { TypeCard } from "@yggdrasil/plugin-api";
import { Drawing } from "@yggdrasil/ui";
import { defineMessages } from "react-intl";

const m = defineMessages({
  phasesTitle: {
    id: "annotationType.temporal.phases.title",
    defaultMessage: "Phases",
  },
  phasesHow: {
    id: "annotationType.temporal.phases.how",
    defaultMessage: "Pick a phase and mark where it starts; it lasts until the next one starts.",
  },
  phasesData: {
    id: "annotationType.temporal.phases.data",
    defaultMessage: "You get the whole recording split into phases, with the length of each.",
  },
  intervalTitle: {
    id: "annotationType.temporal.interval.title",
    defaultMessage: "Stretches of a video",
  },
  intervalHow: {
    id: "annotationType.temporal.interval.how",
    defaultMessage:
      "Go to the first frame, press Start, then go to the last frame and press End. Stretches may overlap.",
  },
  intervalData: {
    id: "annotationType.temporal.interval.data",
    defaultMessage: "You get when each thing starts and ends, such as an instrument in use.",
  },
  frameTagTitle: {
    id: "annotationType.temporal.frameTag.title",
    defaultMessage: "Single frames",
  },
  frameTagHow: {
    id: "annotationType.temporal.frameTag.how",
    defaultMessage: "Stop on a frame and tag it, such as the best view.",
  },
  frameTagData: {
    id: "annotationType.temporal.frameTag.data",
    defaultMessage: "You get the exact frame and time of each tag.",
  },
  signalIntervalTitle: {
    id: "annotationType.temporal.signalInterval.title",
    defaultMessage: "Stretches of a signal",
  },
  signalIntervalHow: {
    id: "annotationType.temporal.signalInterval.how",
    defaultMessage: "Drag across the trace, on every channel or on one.",
  },
  signalIntervalData: {
    id: "annotationType.temporal.signalInterval.data",
    defaultMessage:
      "You get the start and end of each stretch in seconds, such as an episode of atrial fibrillation.",
  },
  signalEventTitle: {
    id: "annotationType.temporal.signalEvent.title",
    defaultMessage: "Instants of a signal",
  },
  signalEventHow: {
    id: "annotationType.temporal.signalEvent.how",
    defaultMessage: "Click the trace where something happens, such as a premature beat.",
  },
  signalEventData: {
    id: "annotationType.temporal.signalEvent.data",
    defaultMessage: "You get the time of each event in seconds.",
  },
});

function PhasesDrawing() {
  return (
    <Drawing>
      <rect x="10" y="10" width="100" height="38" className="fill-white/15" />
      <rect x="10" y="56" width="30" height="12" className="fill-label-2" />
      <rect x="40" y="56" width="44" height="12" className="fill-label-3" />
      <rect x="84" y="56" width="26" height="12" className="fill-label-4" />
      <path d="M40 52v20M84 52v20" className="stroke-white" />
    </Drawing>
  );
}

function IntervalDrawing() {
  return (
    <Drawing>
      <rect x="10" y="8" width="100" height="34" className="fill-white/15" />
      <rect x="24" y="49" width="38" height="9" className="fill-label-2" />
      <rect x="50" y="63" width="46" height="9" className="fill-label-3" />
    </Drawing>
  );
}

function FrameTagDrawing() {
  return (
    <Drawing>
      {[0, 1, 2, 3, 4].map((i) => (
        <rect
          key={i}
          x={8 + i * 21.5}
          y="26"
          width="18"
          height="28"
          className={i === 3 ? "fill-label-2/40 stroke-label-2" : "fill-white/15"}
        />
      ))}
    </Drawing>
  );
}

function SignalIntervalDrawing() {
  return (
    <Drawing>
      <rect x="42" y="8" width="38" height="64" className="fill-label-2/30" />
      <path
        d="M6 42h14l4-20 5 34 4-14h14l4-20 5 34 4-14h14l4-20 5 34 4-14h22"
        className="fill-none stroke-white/70"
      />
    </Drawing>
  );
}

function SignalEventDrawing() {
  return (
    <Drawing>
      <path
        d="M6 42h14l4-20 5 34 4-14h14l4-20 5 34 4-14h14l4-20 5 34 4-14h22"
        className="fill-none stroke-white/70"
      />
      <path d="M51 8v64M78 8v64" className="stroke-label-2" />
    </Drawing>
  );
}

export const cards = {
  phases: {
    group: "time",
    title: m.phasesTitle,
    how: m.phasesHow,
    data: m.phasesData,
    drawing: PhasesDrawing,
  },
  interval: {
    group: "time",
    title: m.intervalTitle,
    how: m.intervalHow,
    data: m.intervalData,
    drawing: IntervalDrawing,
  },
  frameTag: {
    group: "time",
    title: m.frameTagTitle,
    how: m.frameTagHow,
    data: m.frameTagData,
    drawing: FrameTagDrawing,
  },
  signalInterval: {
    group: "time",
    title: m.signalIntervalTitle,
    how: m.signalIntervalHow,
    data: m.signalIntervalData,
    drawing: SignalIntervalDrawing,
  },
  signalEvent: {
    group: "time",
    title: m.signalEventTitle,
    how: m.signalEventHow,
    data: m.signalEventData,
    drawing: SignalEventDrawing,
  },
} satisfies Record<string, TypeCard>;
