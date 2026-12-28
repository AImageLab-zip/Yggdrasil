/** The Data page's tabs, kept in the address as `view`; absent, the page picks (`Data.tsx`). */
export const DATA_VIEWS = ["folders", "patients"] as const;
export type DataView = (typeof DATA_VIEWS)[number];

export interface DataSearch {
  /** The patient, study or series picked in the Patients tab. */
  readonly item?: string;
  readonly view?: DataView;
}

export function parseDataSearch(search: Record<string, unknown>): DataSearch {
  const view = DATA_VIEWS.find((v) => v === search.view);
  return {
    ...(typeof search.item === "string" && { item: search.item }),
    ...(view && { view }),
  };
}
