/** The small pictures of the cards the platform itself brings: folders, the area, a follow-up. */
import { Drawing, DrawnSlice } from "@yggdrasil/ui";

/** A folder at `x`, `y`, with a mark of the person's colour for each name on it. */
function Folder({ x, y, people = [] }: { x: number; y: number; people?: readonly string[] }) {
  return (
    <g>
      <path d={`M${x} ${y + 4}v-4h12l4 4h16v20h-32z`} className="fill-white/20 stroke-white/50" />
      {people.map((fill, i) => (
        <g key={fill} className={fill}>
          <rect x={x + 6 + i * 11} y={y + 9} width="5" height="5" />
          <rect x={x + 4 + i * 11} y={y + 15} width="9" height="5" />
        </g>
      ))}
    </g>
  );
}

const PEOPLE = ["fill-label-2", "fill-label-3", "fill-label-7"] as const;

export function OneListDrawing() {
  return (
    <Drawing>
      {[0, 1, 2, 3, 4].map((i) => (
        <g key={i}>
          <rect x="16" y={10 + i * 13} width="70" height="8" className="fill-white/20" />
          {i < 3 && <rect x="92" y={11 + i * 13} width="6" height="6" className={PEOPLE[i]} />}
        </g>
      ))}
    </Drawing>
  );
}

export function ReaderFoldersDrawing() {
  return (
    <Drawing>
      <Folder x={4} y={28} people={["fill-label-2"]} />
      <Folder x={44} y={28} people={["fill-label-3"]} />
      <Folder x={84} y={28} people={["fill-label-7"]} />
    </Drawing>
  );
}

export function BatchFoldersDrawing() {
  return (
    <Drawing>
      <Folder x={4} y={28} />
      <Folder x={44} y={28} />
      <Folder x={84} y={28} />
    </Drawing>
  );
}

export function ReadByTwoDrawing() {
  return (
    <Drawing>
      <Folder x={16} y={8} people={["fill-label-2"]} />
      <Folder x={72} y={8} people={["fill-label-3"]} />
      <Folder x={44} y={46} people={["fill-label-2", "fill-label-3"]} />
    </Drawing>
  );
}

export function AreaDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path d="M0 0h120v80H0zM18 14v46h52V14z" fillRule="evenodd" className="fill-black/60" />
      <rect x="18" y="14" width="52" height="46" className="fill-none stroke-label-9" />
    </Drawing>
  );
}

export function ShowIfDrawing() {
  return (
    <Drawing>
      <rect x="14" y="12" width="66" height="16" className="fill-white/20" />
      <rect x="20" y="17" width="6" height="6" className="fill-label-2" />
      <path d="M23 28v20h13" className="fill-none stroke-white/60" />
      <rect x="38" y="40" width="66" height="16" className="fill-white/20 stroke-label-2" />
    </Drawing>
  );
}
