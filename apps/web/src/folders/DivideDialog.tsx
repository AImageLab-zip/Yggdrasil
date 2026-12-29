/**
 * "Divide patients" (spec §6): one folder for each chosen reader, or a number of folders to put
 * people on later; optionally some patients two people both read, in a folder of their own. The
 * patients are shuffled once and dealt evenly; what will be made shows before anything is. When it
 * fails halfway, the result says which folders are made and the button makes the others.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Checkbox,
  CheckboxGroup,
  cn,
  NumberField,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
} from "@yggdrasil/ui";
import { useMemo, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { createFolder, movePatients, refreshFolders, setFolderReaders } from "./data.ts";
import { Actions, Failure, FolderDialog } from "./dialogs.tsx";
import { divide, freeName, freeNumbers, shuffled } from "./model.ts";

const messages = defineMessages({
  title: { id: "folders.divide", defaultMessage: "Divide patients" },
  how: { id: "folders.divide.how", defaultMessage: "Make" },
  byReader: { id: "folders.divide.byReader", defaultMessage: "One folder for each reader" },
  byCount: { id: "folders.divide.byCount", defaultMessage: "A number of folders" },
  readers: { id: "folders.divide.readers", defaultMessage: "Readers" },
  count: { id: "folders.divide.count", defaultMessage: "Folders" },
  countHelp: {
    id: "folders.divide.countHelp",
    defaultMessage: "Open to every reader until you put people on them.",
  },
  twice: { id: "folders.divide.twice", defaultMessage: "Patients two people read" },
  twiceHelp: {
    id: "folders.divide.twiceHelp",
    defaultMessage: "To measure agreement. They go into a folder of their own.",
  },
  first: { id: "folders.divide.first", defaultMessage: "First reader" },
  second: { id: "folders.divide.second", defaultMessage: "Second reader" },
  result: { id: "folders.divide.result", defaultMessage: "Result" },
  folder: { id: "folders.column.folder", defaultMessage: "Folder" },
  patients: { id: "folders.column.patients", defaultMessage: "Patients" },
  everyReader: { id: "folders.openToAll", defaultMessage: "Open to every reader" },
  pickReaders: { id: "folders.divide.pickReaders", defaultMessage: "Choose who reads." },
  pickTwo: { id: "folders.divide.pickTwo", defaultMessage: "Choose two different people." },
  done: { id: "folders.divide.done", defaultMessage: "Made" },
  continue: { id: "folders.divide.continue", defaultMessage: "Make the rest" },
  readByTwo: { id: "folders.divide.readByTwo", defaultMessage: "Read by two" },
});
const loose = defineMessage<{ patients: number }>({
  id: "folders.divide.loose",
  defaultMessage:
    "{patients, plural, one {# patient in no folder} other {# patients in no folder}}, shuffled.",
});
const selection = defineMessage<{ patients: number }>({
  id: "folders.divide.selection",
  defaultMessage:
    "{patients, plural, one {# selected patient} other {# selected patients}}, shuffled.",
});
const batch = defineMessage<{ n: number }>({
  id: "folders.divide.batch",
  defaultMessage: "Batch {n, number}",
});
const stopped = defineMessage<{ made: number; folders: number }>({
  id: "folders.divide.stopped",
  defaultMessage:
    "{made, number} of {folders, plural, one {# folder} other {# folders}} made. The other patients have not moved.",
});
const make = defineMessage<{ folders: number }>({
  id: "folders.divide.make",
  defaultMessage: "{folders, plural, =0 {Make folders} one {Make # folder} other {Make # folders}}",
});

/** More would be a mistake; a project may still have more folders. */
const MOST = 100;

export function DivideDialog({
  projectId,
  patientIds,
  selected,
  annotators,
  taken,
  onDone,
  close,
}: {
  projectId: string;
  patientIds: readonly string[];
  /** The patients are the admin's selection, not those in no folder. */
  selected: boolean;
  annotators: ReadonlyMap<string, string>;
  /** The names of the folders there are. */
  taken: ReadonlySet<string>;
  onDone: () => void;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const people = [...annotators.keys()];
  const [kind, setKind] = useState<"readers" | "folders">(
    people.length > 0 ? "readers" : "folders",
  );
  const [readers, setReaders] = useState<string[]>([]);
  const [count, setCount] = useState(2);
  const [twice, setTwice] = useState(0);
  const [pair, setPair] = useState<{ first?: string; second?: string }>({});
  // Shuffled once, so the result shown is the one made.
  const mixed = useMemo(() => shuffled(patientIds), [patientIds]);
  // The two readers follow those chosen above, until picked here.
  const first = pair.first ?? readers[0];
  const second = pair.second ?? readers.find((id) => id !== first);
  const two = first && second && first !== second ? ([first, second] as const) : undefined;
  const missing =
    kind === "readers" && readers.length === 0
      ? messages.pickReaders
      : twice > 0 && !two
        ? messages.pickTwo
        : undefined;
  const wanted = useMemo(() => {
    if (missing) return [];
    const folders = divide(mixed, {
      into: kind === "readers" ? { kind, userIds: readers } : { kind, count },
      ...(twice > 0 && two && { twice: { count: twice, userIds: two } }),
    });
    const word = (n: number) => intl.formatMessage(batch, { n });
    const numbers = freeNumbers(folders.length, word, taken);
    return folders.map((folder, i) => ({
      ...folder,
      name:
        folder.key === "twice"
          ? freeName(intl.formatMessage(messages.readByTwo), taken)
          : word(numbers[i] ?? i + 1),
    }));
  }, [missing, mixed, kind, readers, count, twice, first, second, annotators, taken, intl]);
  // From the first press on the plan stands: a failure leaves some of it made, and pressing
  // again goes on with the rest. A folder made without its patients keeps its ID.
  const [begun, setBegun] = useState<typeof wanted>();
  const [made, setMade] = useState<ReadonlySet<string>>(new Set());
  const ids = useRef(new Map<string, string>());
  const plan = begun ?? wanted;
  const apply = useMutation({
    mutationFn: async () => {
      setBegun(plan);
      for (const folder of plan) {
        if (made.has(folder.key)) continue;
        const id = ids.current.get(folder.key) ?? (await createFolder(projectId, folder.name));
        ids.current.set(folder.key, id);
        // The names first: its patients are never open to everybody on the way.
        if (folder.readers.length > 0) await setFolderReaders(projectId, id, folder.readers);
        await movePatients(projectId, id, folder.patientIds);
        setMade((held) => new Set(held).add(folder.key));
      }
    },
    onSuccess: () => {
      onDone();
      close();
    },
    onSettled: () => refreshFolders(queryClient, projectId),
  });
  const person = (label: string, value: string | undefined, key: "first" | "second") => (
    <Select
      label={label}
      selectedKey={value ?? null}
      onSelectionChange={(id) => setPair((held) => ({ ...held, [key]: String(id) }))}
      className="min-w-0 flex-1"
      data-guide={`divide-${key}`}
    >
      {people.map((id) => (
        <SelectItem key={id} id={id}>
          {annotators.get(id) ?? id}
        </SelectItem>
      ))}
    </Select>
  );
  return (
    <FolderDialog
      title={intl.formatMessage(messages.title)}
      guide="divide-dialog"
      className="max-w-3xl"
      close={close}
    >
      <p className="text-sm text-fg-muted">
        {intl.formatMessage(selected ? selection : loose, { patients: patientIds.length })}
      </p>
      <div className={cn("grid gap-x-6 gap-y-4", !begun && "sm:grid-cols-2")}>
        <div className={cn("flex min-w-0 flex-col gap-4", begun && "hidden")}>
          <RadioGroup
            label={intl.formatMessage(messages.how)}
            value={kind}
            onChange={(value) => setKind(value as typeof kind)}
            data-guide="divide-kind"
          >
            <Radio value="readers" isDisabled={people.length === 0}>
              {intl.formatMessage(messages.byReader)}
            </Radio>
            <Radio value="folders">{intl.formatMessage(messages.byCount)}</Radio>
          </RadioGroup>
          {kind === "readers" ? (
            <CheckboxGroup
              label={intl.formatMessage(messages.readers)}
              value={readers}
              onChange={setReaders}
              className="max-h-52 overflow-y-auto"
              data-guide="divide-readers"
            >
              {people.map((id) => (
                <Checkbox key={id} value={id}>
                  <span className="wrap-anywhere">{annotators.get(id)}</span>
                </Checkbox>
              ))}
            </CheckboxGroup>
          ) : (
            <NumberField
              label={intl.formatMessage(messages.count)}
              description={intl.formatMessage(messages.countHelp)}
              value={count}
              onChange={(value) => setCount(Number.isNaN(value) ? 1 : value)}
              minValue={1}
              maxValue={MOST}
              className="max-w-72"
              data-guide="divide-count"
            />
          )}
          {people.length > 1 && (
            <NumberField
              label={intl.formatMessage(messages.twice)}
              description={intl.formatMessage(messages.twiceHelp)}
              value={twice}
              onChange={(value) => setTwice(Number.isNaN(value) ? 0 : value)}
              minValue={0}
              maxValue={patientIds.length}
              className="max-w-72"
              data-guide="divide-twice"
            />
          )}
          {twice > 0 && (
            <div className="flex gap-3">
              {person(intl.formatMessage(messages.first), first, "first")}
              {person(intl.formatMessage(messages.second), second, "second")}
            </div>
          )}
        </div>
        <section
          className="flex min-w-0 flex-col gap-1.5"
          aria-label={intl.formatMessage(messages.result)}
        >
          <h3 className="text-xs font-medium">{intl.formatMessage(messages.result)}</h3>
          {missing ? (
            <p className="text-sm text-fg-muted">{intl.formatMessage(missing)}</p>
          ) : (
            <div className="max-h-80 overflow-y-auto border border-line">
              <table className="w-full text-sm" data-guide="divide-result">
                <thead className="border-b border-line text-xs text-fg-muted">
                  <tr>
                    <th className="px-3 py-2 text-start font-medium">
                      {intl.formatMessage(messages.folder)}
                    </th>
                    <th className="px-3 py-2 text-end font-medium">
                      {intl.formatMessage(messages.patients)}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {plan.map((folder) => (
                    <tr key={folder.key} className="border-b border-line last:border-0">
                      <td className="px-3 py-2">
                        <span className="wrap-anywhere">{folder.name}</span>
                        {made.has(folder.key) && (
                          <span className="ms-2 text-xs text-signal-600" data-guide="divide-made">
                            {intl.formatMessage(messages.done)}
                          </span>
                        )}
                        <span className="block text-xs wrap-anywhere text-fg-muted">
                          {folder.readers.length === 0
                            ? intl.formatMessage(messages.everyReader)
                            : intl.formatList(
                                folder.readers.map((id) => annotators.get(id) ?? id),
                                { type: "conjunction" },
                              )}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-end font-mono text-xs tabular-nums">
                        {intl.formatNumber(folder.patientIds.length)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
      <Failure error={apply.error} />
      {apply.isError && (
        <p className="text-sm" data-guide="divide-stopped">
          {intl.formatMessage(stopped, { made: made.size, folders: plan.length })}
        </p>
      )}
      <Actions close={close}>
        <Button
          variant="primary"
          onPress={() => apply.mutate()}
          isDisabled={plan.length === 0}
          isPending={apply.isPending}
          data-guide="divide-apply"
        >
          {begun && !apply.isPending ? (
            <FormattedMessage {...messages.continue} />
          ) : (
            <FormattedMessage {...make} values={{ folders: plan.length }} />
          )}
        </Button>
      </Actions>
    </FolderDialog>
  );
}
