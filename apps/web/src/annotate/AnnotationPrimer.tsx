/**
 * The first-time guide to drawing and fixing outlines (spec §12): the first time an account
 * annotates an outline task, the workspace opens it in the middle of the screen, before any work:
 * a few steps, each one thing the reader needs (draw an outline with clicks and traces, select
 * one and the outline tool is on, redraw a stretch, move a corner, others' work when the task has
 * it, how the work is submitted), with a picture of the gesture. It never holds the reader: Skip,
 * or Escape, leaves it at any step. Read or left, it is recorded for the account (`useFirstTime`),
 * so it shows on no other device; the page's Guide tells the same again.
 */
import { Button, Modal } from "@yggdrasil/ui";
import { PenTool } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Heading, Dialog as RACDialog } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { useFirstTime } from "../guides/GuideContext.tsx";

/**
 * The account's record that it went through this guide (a guide-state key). Kept when the outline
 * tool learned to trace (20 December 2026) and the guide gained its "Draw an outline" step: the
 * clicks it taught work as before, the tool's tooltip and the page's Guide say the rest, and
 * every annotator who read it would otherwise meet the whole guide again in the middle of work.
 */
export const PRIMER_KEY = "primer.polygon";

const progressMessage = defineMessage<{ current: number; total: number }>({
  id: "primer.progress",
  defaultMessage: "Step {current} of {total}",
});

const redrawMessage = defineMessage<{ key: string }>({
  id: "primer.redraw",
  defaultMessage:
    "The quickest fix: draw from a point on the outline to another point on it. The stretch between them is replaced by your stroke, with no corner to move one by one. Magnetic ({key}), on by default, makes the stroke follow the edges of the image.",
});

const finishMessage = defineMessage<{ submits: "yes" | "no"; key: string }>({
  id: "primer.finish",
  defaultMessage:
    "{submits, select, yes {Your work saves by itself. When every outline is right, Next item ({key}) submits it and opens the next image.} other {Your work saves by itself and is submitted once complete. Next item ({key}) opens the next image.}}",
});

const messages = defineMessages({
  title: { id: "primer.title", defaultMessage: "How to draw and fix an outline" },
  once: {
    id: "primer.once",
    defaultMessage: "This guide shows once. The Guide in the More menu tells it again.",
  },
  skip: { id: "primer.skip", defaultMessage: "Skip" },
  back: { id: "primer.back", defaultMessage: "Back" },
  next: { id: "primer.next", defaultMessage: "Next" },
  start: { id: "primer.start", defaultMessage: "Start annotating" },
  drawTitle: { id: "primer.drawTitle", defaultMessage: "Draw an outline" },
  draw: {
    id: "primer.draw",
    defaultMessage:
      "Click for corners, or press and drag to trace; mix both in one outline. Close it on the first point, with a double click or with Enter. Backspace takes back the last corner or traced stretch.",
  },
  selectTitle: { id: "primer.selectTitle", defaultMessage: "Select an outline" },
  select: {
    id: "primer.select",
    defaultMessage:
      "Click an outline on the image, or its row in the list. The outline tool turns on by itself: you are ready to fix it. Click another outline to move on to that one.",
  },
  redrawTitle: { id: "primer.redrawTitle", defaultMessage: "Redraw a wrong stretch" },
  cornerTitle: { id: "primer.cornerTitle", defaultMessage: "Move a corner" },
  corner: {
    id: "primer.corner",
    defaultMessage:
      "For a small change, drag a corner where it belongs. Undo takes back any change. Escape turns the tool off.",
  },
  othersTitle: { id: "primer.othersTitle", defaultMessage: "Others' work" },
  others: {
    id: "primer.others",
    defaultMessage:
      "Under Others' work, each reader who corrected this image is one line, Reader 1, Reader 2 and so on. The eye shows their outlines on the image; Use all makes them your starting point. Nothing you do changes their work or the original outlines.",
  },
  finishTitle: { id: "primer.finishTitle", defaultMessage: "When the image is right" },
});

interface Step {
  readonly title: MessageDescriptor;
  readonly body: ReactNode;
  readonly picture: ReactNode;
}

export interface AnnotationPrimerProps {
  /** A task on screen derives from others' work (`derive: "any"`): its step is shown. */
  readonly others: boolean;
  /** Next item submits (explicit submission). */
  readonly submits: boolean;
  /** The keys as the guides write them. */
  readonly keys: { readonly magnetic: string; readonly next: string };
}

/**
 * Opens itself, once per account, over the workspace in annotation mode on a polygon task (the
 * caller renders it only there).
 */
export function AnnotationPrimer({ others, submits, keys }: AnnotationPrimerProps) {
  const { due, finish } = useFirstTime(PRIMER_KEY);
  // Finished here: closed at once, before the account's state says so.
  const [closed, setClosed] = useState(false);
  if (!due || closed) return null;
  return (
    <PrimerDialog
      others={others}
      submits={submits}
      keys={keys}
      onFinish={() => {
        setClosed(true);
        finish();
      }}
    />
  );
}

/** The guide's steps in a dialog: read to its end, or left with Skip or Escape. */
export function PrimerDialog({
  others,
  submits,
  keys,
  onFinish,
}: AnnotationPrimerProps & { onFinish: () => void }) {
  const intl = useIntl();
  const [index, setIndex] = useState(0);
  const steps: Step[] = [
    {
      title: messages.drawTitle,
      body: <FormattedMessage {...messages.draw} />,
      picture: <DrawPicture />,
    },
    {
      title: messages.selectTitle,
      body: <FormattedMessage {...messages.select} />,
      picture: <SelectPicture />,
    },
    {
      title: messages.redrawTitle,
      body: <FormattedMessage {...redrawMessage} values={{ key: keys.magnetic }} />,
      picture: <RedrawPicture />,
    },
    {
      title: messages.cornerTitle,
      body: <FormattedMessage {...messages.corner} />,
      picture: <CornerPicture />,
    },
    ...(others
      ? [
          {
            title: messages.othersTitle,
            body: <FormattedMessage {...messages.others} />,
            picture: <OthersPicture />,
          },
        ]
      : []),
    {
      title: messages.finishTitle,
      body: (
        <FormattedMessage
          {...finishMessage}
          values={{ submits: submits ? "yes" : "no", key: keys.next }}
        />
      ),
      picture: null,
    },
  ];
  const step = steps[index] as Step;
  const last = index === steps.length - 1;
  return (
    <Modal
      isOpen
      // A press outside is too easy to make by accident; Escape and Skip are deliberate.
      isDismissable={false}
      onOpenChange={(open) => !open && onFinish()}
      className="max-w-lg"
      data-guide="annotation-primer"
    >
      <RACDialog role="alertdialog" className="flex flex-col gap-3 p-5 outline-none">
        <div className="flex items-baseline justify-between gap-3">
          <Heading slot="title" className="flex flex-col text-base font-semibold">
            <span className="text-xs font-medium text-fg-muted">
              {intl.formatMessage(messages.title)}
            </span>
            <FormattedMessage {...step.title} />
          </Heading>
          <span className="shrink-0 text-xs text-fg-muted" data-guide="primer-progress">
            <FormattedMessage
              {...progressMessage}
              values={{ current: index + 1, total: steps.length }}
            />
          </span>
        </div>
        {index === 0 && (
          <p className="text-sm font-medium text-guide-amber" data-guide="primer-once">
            <FormattedMessage {...messages.once} />
          </p>
        )}
        {step.picture && (
          <div className="flex justify-center rounded-panel border border-line bg-ink-950 p-2">
            {step.picture}
          </div>
        )}
        <p className="text-sm leading-relaxed" data-guide="primer-body">
          {step.body}
        </p>
        <div className="flex justify-end gap-2 pt-1">
          {!last && (
            <Button variant="ghost" className="me-auto" onPress={onFinish} data-guide="primer-skip">
              <FormattedMessage {...messages.skip} />
            </Button>
          )}
          {index > 0 && (
            <Button onPress={() => setIndex(index - 1)} data-guide="primer-back">
              <FormattedMessage {...messages.back} />
            </Button>
          )}
          <Button
            variant="primary"
            // Focus starts on the way forward, as in the page tours.
            autoFocus
            onPress={() => (last ? onFinish() : setIndex(index + 1))}
            data-guide={last ? "primer-start" : "primer-next"}
          >
            <FormattedMessage {...(last ? messages.start : messages.next)} />
          </Button>
        </div>
      </RACDialog>
    </Modal>
  );
}

// The pictures: a tooth-like outline in a label colour, the gesture in the guides' amber. They
// move with SVG animation, which a reader who asked for reduced motion does not get.

const OUTLINE = "#38bdf8";
const GESTURE = "#f5b301";
const motion = () =>
  typeof matchMedia !== "function" || !matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The outline, its right side bulging out where the image's edge does not. */
const WRONG =
  "M70 28 C70 14 130 14 130 28 C170 40 168 66 134 74 C134 96 112 104 100 104 C86 104 66 96 66 74 Z";
/** The right side as it should be: the stroke that replaces the bulge. */
const RIGHT_SIDE = "M130 28 C136 42 137 58 134 74";

function Frame({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <svg
      viewBox="0 0 200 120"
      className="h-32 w-auto max-w-full"
      role={label ? "img" : undefined}
      aria-hidden={label ? undefined : true}
      aria-label={label}
    >
      {/* The image under the outline: a tooth's crown, faint. */}
      <path
        d="M70 28 C70 14 130 14 130 28 C136 42 137 58 134 74 C134 96 112 104 100 104 C86 104 66 96 66 74 Z"
        fill="#e7e5e4"
        opacity={0.14}
      />
      {children}
    </svg>
  );
}

/** The corners clicked on the left of the tooth, then its right side and base traced. */
const CORNERS: readonly (readonly [number, number])[] = [
  [66, 74],
  [70, 28],
  [130, 28],
];
const TRACED = "M130 28 C136 42 137 58 134 74 C134 96 112 104 100 104 C86 104 66 96 66 74";

function DrawPicture() {
  const moving = motion();
  const timing = { dur: "5s", repeatCount: "indefinite" } as const;
  /** Shown from `at` (a share of the loop) on. */
  const from = (at: number) =>
    moving && (
      <animate
        attributeName="opacity"
        values="0;0;1;1"
        keyTimes={`0;${at};${at + 0.01};1`}
        {...timing}
      />
    );
  const times = [0.06, 0.16, 0.26];
  return (
    <Frame>
      {/* Closed: the outline fills once the trace ends on the first corner. */}
      <path
        d={`M66 74 L70 28 L130 28 ${TRACED.slice(TRACED.indexOf("C"))} Z`}
        fill={OUTLINE}
        fillOpacity={0.12}
        stroke="none"
      >
        {from(0.8)}
      </path>
      {/* The corners and the straight edges between them, a click each. */}
      {CORNERS.slice(1).map(([x, y], i) => {
        const [px, py] = CORNERS[i] as readonly [number, number];
        return (
          <line key={`${x},${y}`} x1={px} y1={py} x2={x} y2={y} stroke={OUTLINE} strokeWidth={2}>
            {from(times[i + 1] as number)}
          </line>
        );
      })}
      {CORNERS.map(([x, y], i) => (
        <g key={`${x},${y}`}>
          <circle cx={x} cy={y} r={3} fill={OUTLINE}>
            {from(times[i] as number)}
          </circle>
          {/* The click. */}
          {moving && (
            <circle cx={x} cy={y} r={2} fill="none" stroke={GESTURE} strokeWidth={2} opacity={0}>
              <animate
                attributeName="r"
                values={`2;2;10;10`}
                keyTimes={`0;${times[i]};${(times[i] as number) + 0.08};1`}
                {...timing}
              />
              <animate
                attributeName="opacity"
                values="0;0;1;0;0"
                keyTimes={`0;${times[i]};${(times[i] as number) + 0.01};${(times[i] as number) + 0.08};1`}
                {...timing}
              />
            </circle>
          )}
        </g>
      ))}
      {/* The trace: pressed on the last corner, dragged round to the first, where it closes. */}
      <path
        d={TRACED}
        fill="none"
        stroke={moving ? GESTURE : OUTLINE}
        strokeWidth={2.5}
        strokeLinecap="round"
        pathLength={1}
        strokeDasharray="1"
        strokeDashoffset={0}
      >
        {moving && (
          <>
            <animate
              attributeName="stroke-dashoffset"
              values="1;1;0;0"
              keyTimes="0;0.34;0.76;1"
              {...timing}
            />
            <animate
              attributeName="stroke"
              values={`${GESTURE};${GESTURE};${OUTLINE};${OUTLINE}`}
              keyTimes="0;0.79;0.8;1"
              {...timing}
            />
          </>
        )}
      </path>
    </Frame>
  );
}

function SelectPicture() {
  const moving = motion();
  return (
    <Frame>
      <path d={WRONG} fill={OUTLINE} fillOpacity={0.12} stroke={OUTLINE} strokeWidth={1.5}>
        {moving && (
          <animate
            attributeName="stroke-width"
            values="1.5;1.5;3;3"
            keyTimes="0;0.35;0.4;1"
            dur="3s"
            repeatCount="indefinite"
          />
        )}
      </path>
      {/* The click. */}
      <circle cx={100} cy={60} r={4} fill="none" stroke={GESTURE} strokeWidth={2}>
        {moving && (
          <animate
            attributeName="r"
            values="2;12;12"
            keyTimes="0;0.35;1"
            dur="3s"
            repeatCount="indefinite"
          />
        )}
        {moving && (
          <animate
            attributeName="opacity"
            values="1;0;0"
            keyTimes="0;0.4;1"
            dur="3s"
            repeatCount="indefinite"
          />
        )}
      </circle>
      {/* The outline tool, on (green, as the toolbar shows it). */}
      <g transform="translate(160 12)">
        <rect width={28} height={28} rx={6} fill="#4ade80" fillOpacity={0.15} stroke="#4ade80" />
        <PenTool x={6} y={6} width={16} height={16} color="#4ade80" />
        {moving && (
          <animate
            attributeName="opacity"
            values="0;0;1;1"
            keyTimes="0;0.38;0.42;1"
            dur="3s"
            repeatCount="indefinite"
          />
        )}
      </g>
    </Frame>
  );
}

function RedrawPicture() {
  const moving = motion();
  const timing = { dur: "4s", repeatCount: "indefinite" } as const;
  return (
    <Frame>
      {/* The outline: the bulge goes once the stroke ends on the outline. */}
      <path d={WRONG} fill="none" stroke={OUTLINE} strokeWidth={2}>
        {moving && (
          <animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.55;0.62;1" {...timing} />
        )}
      </path>
      <path
        d="M70 28 C70 14 130 14 130 28 M134 74 C134 96 112 104 100 104 C86 104 66 96 66 74 Z"
        fill="none"
        stroke={OUTLINE}
        strokeWidth={2}
        opacity={moving ? 0 : 1}
      >
        {moving && (
          <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.55;0.62;1" {...timing} />
        )}
      </path>
      {/* The stroke, drawn from one point of the outline to another. */}
      <path
        d={RIGHT_SIDE}
        fill="none"
        stroke={GESTURE}
        strokeWidth={2.5}
        strokeLinecap="round"
        pathLength={1}
        strokeDasharray="1"
        strokeDashoffset={0}
      >
        {moving && (
          <>
            <animate
              attributeName="stroke-dashoffset"
              values="1;1;0;0"
              keyTimes="0;0.15;0.5;1"
              {...timing}
            />
            <animate
              attributeName="stroke"
              values={`${GESTURE};${GESTURE};${OUTLINE};${OUTLINE}`}
              keyTimes="0;0.55;0.62;1"
              {...timing}
            />
          </>
        )}
      </path>
      {/* Where the stroke starts and ends: on the outline. */}
      <circle cx={130} cy={28} r={3} fill={GESTURE} />
      <circle cx={134} cy={74} r={3} fill={GESTURE}>
        {moving && (
          <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.48;0.5;1" {...timing} />
        )}
      </circle>
    </Frame>
  );
}

function CornerPicture() {
  const moving = motion();
  const before = "70,24 130,24 158,56 134,92 100,104 66,92 62,56";
  const after = "70,24 130,24 138,56 134,92 100,104 66,92 62,56";
  return (
    <Frame>
      <polygon points={before} fill={OUTLINE} fillOpacity={0.12} stroke={OUTLINE} strokeWidth={2}>
        {moving && (
          <animate
            attributeName="points"
            values={`${before};${before};${after};${after}`}
            keyTimes="0;0.25;0.6;1"
            dur="3.5s"
            repeatCount="indefinite"
          />
        )}
      </polygon>
      {[
        [70, 24],
        [130, 24],
        [134, 92],
        [100, 104],
        [66, 92],
        [62, 56],
      ].map(([x, y]) => (
        <circle key={`${x},${y}`} cx={x} cy={y} r={3} fill={OUTLINE} />
      ))}
      {/* The corner being dragged. */}
      <circle cx={moving ? 158 : 138} cy={56} r={4.5} fill={GESTURE} stroke="white" strokeWidth={1}>
        {moving && (
          <animate
            attributeName="cx"
            values="158;158;138;138"
            keyTimes="0;0.25;0.6;1"
            dur="3.5s"
            repeatCount="indefinite"
          />
        )}
      </circle>
    </Frame>
  );
}

function OthersPicture() {
  const moving = motion();
  return (
    <Frame>
      <path d={WRONG} fill="none" stroke={OUTLINE} strokeWidth={2} />
      {/* A reader's outline, dashed while it is only shown. */}
      <path
        d="M70 28 C70 14 130 14 130 28 C136 42 137 58 134 74 C134 96 112 104 100 104 C86 104 66 96 66 74 Z"
        fill="none"
        stroke="#c084fc"
        strokeWidth={2}
        strokeDasharray="5 3"
      >
        {moving && (
          <animate
            attributeName="opacity"
            values="0;0;1;1;0"
            keyTimes="0;0.2;0.3;0.85;1"
            dur="3.5s"
            repeatCount="indefinite"
          />
        )}
      </path>
    </Frame>
  );
}
