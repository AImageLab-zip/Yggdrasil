/**
 * The looks of what is chosen, active or current (DESIGN.md, the One Accent Rule): the accent
 * green as a tint, a thin line and the icon or text, never a solid fill. Each look carries a line
 * at 3:1, so a state is never told by its tint alone.
 */

/** A chosen cell of a set, or a pressed toggle (`data-selected`). Its element has a 1 px border. */
export const selectedCellClasses =
  "data-selected:border-signal-600 data-selected:bg-selected data-selected:text-selected-fg data-selected:data-hovered:border-signal-600 data-selected:data-hovered:bg-selected-hover data-selected:data-hovered:text-selected-fg";

/** The same cell for what shows a state of its own (an open panel's icon, the current step). */
export const activeCellClasses =
  "border-signal-600 bg-selected text-selected-fg data-hovered:border-signal-600 data-hovered:bg-selected-hover data-hovered:text-selected-fg";

/** A chosen row of a list (`data-selected`): a tint and a start bar; its text keeps its colours. */
export const selectedRowClasses =
  "relative before:absolute before:inset-y-0 before:start-0 before:w-0.5 data-selected:bg-selected data-selected:data-hovered:bg-selected data-selected:before:bg-signal-600";

/** The same row for what is shown or current by other means than `data-selected`. */
export const activeRowClasses =
  "relative bg-selected before:absolute before:inset-y-0 before:start-0 before:w-0.5 before:bg-signal-600 hover:bg-selected data-hovered:bg-selected";
