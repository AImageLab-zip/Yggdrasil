// Development gallery: every component, side by side in the light and dark themes.
// Its text is sample content, not product copy, so it does not go through catalogs.
import { Copy, FolderOpen, Lock, Pencil, Plus, Trash2, Upload } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  Badge,
  Button,
  Cell,
  Checkbox,
  CheckboxGroup,
  CodeField,
  ColorPicker,
  Column,
  ComboBox,
  Count,
  DateField,
  Dialog,
  DialogTrigger,
  DropZone,
  EmptyState,
  GuideHighlight,
  type GuideStep,
  IconButton,
  Kbd,
  LoadProgressContext,
  type LoadProgressSource,
  Lockup,
  Logo,
  Menu,
  MenuItem,
  MenuTrigger,
  Meter,
  Modal,
  NumberField,
  PageHeader,
  PageState,
  Popover,
  PopoverTrigger,
  ProgressBar,
  Radio,
  RadioGroup,
  Row,
  Select,
  SelectItem,
  Sheet,
  Slider,
  Spinner,
  Stat,
  Tab,
  TabList,
  Table,
  TableBody,
  TableHeader,
  TabPanel,
  Tabs,
  TextArea,
  TextField,
  ToastQueue,
  ToastRegion,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Tree,
  TreeItem,
} from "../src/index.ts";

const toasts = new ToastQueue({ maxVisibleToasts: 3 });

// A volume a third read, for the spinner with bytes.
const GALLERY_PROGRESS = { loaded: 14_000_000, total: 42_000_000 };
const GALLERY_LOAD: LoadProgressSource = {
  subscribe: () => () => {},
  get: () => GALLERY_PROGRESS,
  describe: ({ loaded, total }) =>
    `${Math.round(loaded / 1e6)} MB of ${Math.round(total / 1e6)} MB downloaded and decrypted`,
};

const labels = Array.from({ length: 12 }, (_, i) => `--ygg-label-${i + 1}`);
const swatches = [
  "signal-600",
  "ink-50",
  "ink-100",
  "ink-200",
  "ink-400",
  "ink-600",
  "ink-900",
  "ink-950",
  "guide-amber",
  "ok",
  "warn",
  "error",
  "info",
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-xs font-medium text-fg-muted uppercase">{title}</h2>
      <div className="flex flex-wrap items-start gap-3">{children}</div>
    </section>
  );
}

const GUIDE_STEPS: readonly GuideStep[] = [
  { anchor: "gallery-empty", title: "Empty states", body: ["They say what to do next."] },
  {
    anchor: "gallery-guide",
    title: "Guides",
    body: ["Each step highlights one element.", "Arrows move, Escape closes."],
  },
];

const GUIDE_LABELS = {
  next: "Next",
  previous: "Previous",
  done: "Done",
  close: "Close the guide",
  progress: "{{current}} of {{total}}",
  name: "Guide",
};

function GuideDemo() {
  const [steps, setSteps] = useState<readonly GuideStep[] | null>(null);
  return (
    <>
      <Button onPress={() => setSteps([...GUIDE_STEPS])} data-guide="gallery-guide">
        Start a guide
      </Button>
      <GuideHighlight steps={steps} labels={GUIDE_LABELS} onClose={() => setSteps(null)} />
    </>
  );
}

function CodeDemo() {
  const [code, setCode] = useState("");
  return (
    <CodeField
      label="8-digit code"
      description="Paste “1234 5678”, or type it."
      length={8}
      from="message"
      value={code}
      onChange={setCode}
      className="w-96"
    />
  );
}

function Showcase() {
  return (
    <div className="flex flex-col gap-6">
      <Section title="PageHeader">
        <PageHeader
          className="w-full"
          title="People"
          status={<Badge tone="ok">Active</Badge>}
          subtitle="Lung nodules on chest CT"
          actions={
            <>
              <Button>Export list</Button>
              <Button variant="primary">
                <Plus aria-hidden />
                Invite people
              </Button>
            </>
          }
        />
      </Section>

      <Section title="Stat">
        <div className="grid w-full grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Patients" value="128" />
          <Stat label="Series" value="512" detail="3 sites" />
          <Stat label="Failed jobs" value="2" tone="warn" detail="in the last 24 h" />
          <Stat
            label="Members"
            value="7"
            link={({ className, children }) => (
              <a href="#members" className={className}>
                {children}
              </a>
            )}
          />
        </div>
      </Section>

      <Section title="Brand">
        <Logo size={16} title="Yggdrasil" />
        <Logo size={24} />
        <Logo size={48} />
        <Lockup size="sm" />
        <Lockup />
        <Lockup size="lg" />
      </Section>

      <Section title="Colour">
        {swatches.map((name) => (
          <div key={name} className="flex flex-col items-center gap-1">
            <span
              className="size-8 rounded-control border border-line"
              style={{ background: `var(--ygg-${name})` }}
            />
            <code className="text-xs text-fg-muted">{name}</code>
          </div>
        ))}
      </Section>

      <Section title="Label palette">
        {labels.map((v, i) => (
          <span
            key={v}
            className="flex size-8 items-center justify-center rounded-control font-mono text-xs text-black"
            style={{ background: `var(${v})` }}
          >
            {i + 1}
          </span>
        ))}
      </Section>

      <Section title="Type">
        <div className="flex flex-col gap-1">
          <span className="text-2xl font-semibold">32 Project overview</span>
          <span className="text-xl font-semibold">24 Brain tumour study</span>
          <span className="text-lg font-medium">20 Series 3 of 12</span>
          <span className="text-base">16 Segment the tumour core with the brush.</span>
          <span className="text-sm">14 Upload 3 series</span>
          <span className="text-dense">13 Tumour core (Workspace panel rows only)</span>
          <span className="text-xs text-fg-muted">12 Updated 2 min ago</span>
          <code className="text-sm">1.2.840.113619.2.55.3 · 512 × 512 × 248</code>
          <span className="mt-2 flex items-baseline gap-3">
            <span className="font-pixel text-sm leading-4 tabular-nums">45 / 89</span>
            <span className="text-xs text-fg-muted">
              The pixel accent: tiny counters only (slice position, task counter)
            </span>
          </span>
        </div>
      </Section>

      <Section title="Button">
        <Button variant="primary">
          <Upload aria-hidden />
          Upload 3 series
        </Button>
        <Button>Cancel</Button>
        <Button variant="ghost">Skip</Button>
        {/* Danger only confirms, inside a dialog (see Dialog below). */}
        <Button variant="primary" isDisabled>
          Disabled
        </Button>
      </Section>

      <Section title="DropZone">
        <DropZone onFiles={() => {}} aria-label="Files to upload" className="w-full">
          <p>Drop files or folders here.</p>
          <Button>Choose files</Button>
        </DropZone>
      </Section>

      <Section title="IconButton">
        <IconButton label="Add" icon={Plus} />
        <IconButton label="Copy ID" icon={Copy} variant="secondary" />
        <IconButton label="Edit" icon={Pencil} variant="primary" />
        <IconButton label="Delete" icon={Trash2} variant="secondary" />
      </Section>

      <Section title="TextField">
        <TextField label="Project name" placeholder="Brain MRI 2026" className="w-64" />
        <TextField
          label="Series UID"
          mono
          defaultValue="1.2.840.1136"
          description="DICOM SeriesInstanceUID"
          className="w-64"
        />
        <TextField
          label="Email"
          isInvalid
          defaultValue="not-an-email"
          errorMessage="Enter an email address."
          className="w-64"
        />
      </Section>

      <Section title="CodeField">
        <CodeDemo />
        <CodeField
          label="6-digit code"
          length={6}
          from="authenticator"
          value="123456"
          onChange={() => {}}
          isInvalid
          errorMessage="Wrong code."
          className="w-80"
        />
      </Section>

      <Section title="Checkbox">
        <Checkbox defaultSelected>Required</Checkbox>
        <Checkbox>Allow proposals</Checkbox>
        <Checkbox isIndeterminate>All sites</Checkbox>
        <Checkbox isDisabled>Disabled</Checkbox>
      </Section>

      <Section title="Choice fields">
        <RadioGroup label="Diagnosis" isRequired defaultValue="nevus" className="w-48">
          <Radio value="melanoma">Melanoma</Radio>
          <Radio value="nevus">Nevus</Radio>
          <Radio value="other">Other</Radio>
        </RadioGroup>
        <CheckboxGroup label="Symptoms" description="Any that apply." className="w-48">
          <Checkbox value="cough">Cough</Checkbox>
          <Checkbox value="fever">Fever</Checkbox>
        </CheckboxGroup>
        <ToggleButtonGroup label="Image quality" selectionMode="single" defaultSelectedKeys={["3"]}>
          {["Non-diagnostic", "Poor", "Adequate", "Good", "Excellent"].map((name, i) => (
            <ToggleButton key={name} id={String(i + 1)}>
              {name}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <ToggleButtonGroup
          label="Calcified"
          selectionMode="single"
          isRequired
          errorMessage="Answer this question."
        >
          <ToggleButton id="yes">Yes</ToggleButton>
          <ToggleButton id="no">No</ToggleButton>
        </ToggleButtonGroup>
      </Section>

      <Section title="Value fields">
        <NumberField label="Diameter" unit="mm" minValue={0} defaultValue={12.5} className="w-48" />
        <NumberField
          label="Age"
          description="Whole years."
          isInvalid
          errorMessage="Too high."
          className="w-48"
        />
        <TextArea label="Findings" placeholder="Describe the lesion" className="w-72" />
      </Section>

      <Section title="DateField">
        <GalleryDates />
      </Section>

      <Section title="Select">
        <Select label="Modality" placeholder="Choose" className="w-48">
          <SelectItem id="ct">CT</SelectItem>
          <SelectItem id="mr">MR</SelectItem>
          <SelectItem id="pet">PET/CT</SelectItem>
          <SelectItem id="cbct">CBCT</SelectItem>
        </Select>
      </Section>

      <Section title="ComboBox">
        <ComboBox
          label="Label"
          placeholder="Type to filter"
          emptyText="No label matches."
          className="w-56"
        >
          {["Liver", "Spleen", "Left kidney", "Right kidney", "Pancreas", "Aorta"].map((name) => (
            <SelectItem key={name} id={name}>
              {name}
            </SelectItem>
          ))}
        </ComboBox>
      </Section>

      <Section title="Slider">
        <Slider
          label="Brush diameter"
          unit="mm"
          minValue={1}
          maxValue={100}
          defaultValue={10}
          className="w-56"
        />
        <Slider
          label="Window"
          description="Hounsfield units."
          thumbLabels={["Lower", "Upper"]}
          minValue={-1000}
          maxValue={3000}
          step={10}
          defaultValue={[-160, 240]}
          className="w-56"
        />
        <Slider label="Opacity" unit="%" defaultValue={50} isDisabled className="w-40" />
      </Section>

      <Section title="Colour picker">
        <LabelColour />
      </Section>

      <Section title="Popover">
        <PopoverTrigger>
          <Button>Display</Button>
          <Popover title="Display">
            <p className="text-sm">Shown next to the button that opened it.</p>
            <Slider label="Opacity" unit="%" defaultValue={70} />
          </Popover>
        </PopoverTrigger>
      </Section>

      <Section title="Tooltip">
        <Tooltip content="Encrypts every file in this browser, then sends it.">
          <Button variant="primary">Upload</Button>
        </Tooltip>
        <IconButton label="Copy ID (tooltip on hover and focus)" icon={Copy} />
      </Section>

      <Section title="Menu">
        <MenuTrigger>
          <Button>Actions</Button>
          <Menu>
            <MenuItem id="rename">
              <Pencil aria-hidden />
              Rename
            </MenuItem>
            <MenuItem id="copy">
              <Copy aria-hidden />
              Copy ID
            </MenuItem>
            <MenuItem id="delete" danger>
              <Trash2 aria-hidden />
              Delete
            </MenuItem>
          </Menu>
        </MenuTrigger>
      </Section>

      <Section title="Dialog">
        <DialogTrigger>
          <Button>
            <Trash2 aria-hidden />
            Delete project…
          </Button>
          <Modal>
            <Dialog title="Delete project">
              {({ close }) => (
                <>
                  <p className="text-sm text-fg-muted">
                    Deletes 12 patients, 48 series and their annotations.
                  </p>
                  <div className="flex justify-end gap-2">
                    <Button onPress={close}>Cancel</Button>
                    <Button variant="danger" onPress={close}>
                      Delete
                    </Button>
                  </div>
                </>
              )}
            </Dialog>
          </Modal>
        </DialogTrigger>
      </Section>

      <Section title="Tabs">
        <Tabs className="w-full max-w-md">
          <TabList aria-label="Project">
            <Tab id="data">Data</Tab>
            <Tab id="members">Members</Tab>
            <Tab id="tasks">Tasks</Tab>
          </TabList>
          <TabPanel id="data">48 series, 3 sites.</TabPanel>
          <TabPanel id="members">7 members.</TabPanel>
          <TabPanel id="tasks">4 tasks.</TabPanel>
        </Tabs>
      </Section>

      <Section title="Table">
        <Table aria-label="Recent changes" className="max-w-md">
          <TableHeader>
            <Column isRowHeader>Action</Column>
            <Column>Actor</Column>
            <Column>When</Column>
          </TableHeader>
          <TableBody>
            <Row id="1">
              <Cell>project.create</Cell>
              <Cell>ada@example.org</Cell>
              <Cell>2 days ago</Cell>
            </Row>
            <Row id="2">
              <Cell>member.invite</Cell>
              <Cell>bruno@example.org</Cell>
              <Cell>today</Cell>
            </Row>
          </TableBody>
        </Table>
      </Section>

      <Section title="Tree">
        <Tree
          aria-label="Worklist"
          selectionMode="single"
          defaultExpandedKeys={["p1", "s1"]}
          className="h-48 w-72 rounded-panel border border-line bg-surface p-1"
        >
          <TreeItem id="p1" textValue="P-0001" content="P-0001">
            <TreeItem id="s1" textValue="Baseline" content="Baseline">
              <TreeItem id="ct" textValue="CT chest" content="CT chest" />
              <TreeItem id="mr" textValue="MR T1" content="MR T1" />
            </TreeItem>
          </TreeItem>
          {Array.from({ length: 200 }, (_, i) => {
            const id = `P-${String(i + 2).padStart(4, "0")}`;
            return <TreeItem key={id} id={id} textValue={id} content={id} />;
          })}
        </Tree>
      </Section>

      <Section title="EmptyState">
        <EmptyState
          icon={FolderOpen}
          title="No patients yet."
          description="Uploaders add patients from the upload page."
          action={<Button variant="primary">Upload data</Button>}
          data-guide="gallery-empty"
        />
        <EmptyState size="compact" title="Nothing left in your queue." />
      </Section>

      <Section title="PageState">
        <PageState
          icon={Lock}
          title="No access to this project"
          description="It does not exist, or you are not a member. Ask a project admin for an invitation."
          action={<Button variant="secondary">Back to projects</Button>}
        />
      </Section>

      <Section title="GuideHighlight">
        <GuideDemo />
      </Section>

      <Section title="Sheet">
        <DialogTrigger>
          <Button>Open sheet</Button>
          <Sheet>
            <Dialog title="Tasks">
              <p className="text-sm text-fg-muted">Panels open as bottom sheets on phones.</p>
            </Dialog>
          </Sheet>
        </DialogTrigger>
      </Section>

      <Section title="Toast">
        <Button
          onPress={() =>
            toasts.add({ title: "Upload complete", description: "3 series", tone: "ok" })
          }
        >
          Ok toast
        </Button>
        <Button
          onPress={() =>
            toasts.add({ title: "Upload failed", description: "Quota exceeded", tone: "error" })
          }
        >
          Error toast
        </Button>
        <Button onPress={() => toasts.add({ title: "Draft saved" }, { timeout: 5000 })}>
          Neutral toast
        </Button>
      </Section>

      <Section title="Badge">
        <Badge>draft</Badge>
        <Badge>full access</Badge>
        <Badge tone="ok">accepted</Badge>
        <Badge tone="warn">proposal</Badge>
        <Badge tone="error">rejected</Badge>
        <Badge tone="info">running</Badge>
        <Count>4</Count>
        <Count quiet>12</Count>
      </Section>

      <Section title="Kbd">
        <span className="text-sm">
          Hide panels <Kbd>F</Kbd> · Brush <Kbd>B</Kbd> · Undo <Kbd>Ctrl</Kbd>+<Kbd>Z</Kbd>
        </span>
      </Section>

      <Section title="Meter">
        <Meter label="Storage" value={42} showValue className="w-64" />
        <Meter label="Almost nothing" value={0.1} showValue className="w-64" />
        <Meter label="Almost there" value={99.9} showValue className="w-64" />
        <Meter label="Empty" value={0} showValue className="w-64" />
        <Meter
          label="Storage, nearly full"
          value={85}
          showValue
          warnLabel="Nearly full"
          errorLabel="Full"
          className="w-64"
        />
        <Meter
          label="Storage, full"
          value={100}
          showValue
          warnLabel="Nearly full"
          errorLabel="Full"
          className="w-64"
        />
        <Meter label="Over quota" value={130} showValue className="w-64" />
        <Meter
          label="Readers done"
          value={2}
          maxValue={3}
          valueLabel="2 of 3"
          showValue
          warnAt={2}
          errorAt={2}
          className="w-64"
        />
        <Meter
          label="Readers done, none yet"
          value={0}
          maxValue={4}
          valueLabel="0 of 4"
          showValue
          warnAt={2}
          errorAt={2}
          className="w-64"
        />
        <Meter label="Members, a quota of 5" value={3} maxValue={5} showValue className="w-64" />
      </Section>

      <Section title="ProgressBar">
        <ProgressBar label="Upload" value={64} showValue className="w-64" />
        <ProgressBar label="Photos" value={1} maxValue={3} showValue className="w-64" />
        <ProgressBar label="Decrypting" isIndeterminate className="w-64" />
      </Section>

      <Section title="Spinner">
        <Spinner label="Loading the viewer…" className="h-40 w-64" />
        <LoadProgressContext.Provider value={GALLERY_LOAD}>
          <Spinner
            label="Loading the volume…"
            quips={["Reslicing in three planes…", "Counting the slices twice…"]}
            className="h-48 w-64"
          />
        </LoadProgressContext.Provider>
        <Spinner label="Loading…" size="sm" className="h-24 w-64" />
      </Section>

      <Section title="Viewer surface">
        <div className="flex h-24 w-64 items-center justify-center rounded-panel bg-ink-950 text-xs text-white">
          ink-950
        </div>
      </Section>
    </div>
  );
}

export function Gallery() {
  const [comfortable, setComfortable] = useState(false);
  const density = comfortable ? "comfortable" : "compact";
  return (
    <main className="flex min-h-screen flex-col" data-density={density}>
      <header className="flex items-center gap-4 border-b border-line bg-surface px-4 py-2">
        <Lockup size="sm" />
        <span className="text-xs text-fg-muted">@yggdrasil/ui gallery</span>
        <Checkbox className="ms-auto" isSelected={comfortable} onChange={setComfortable}>
          Comfortable density
        </Checkbox>
      </header>
      <div className="grid flex-1 grid-cols-1 xl:grid-cols-2">
        {(["light", "dark"] as const).map((theme) => (
          <div key={theme} data-theme={theme} className="bg-canvas p-6 text-fg">
            <h1 className="mb-6 text-lg font-semibold">{theme}</h1>
            <Showcase />
          </div>
        ))}
      </div>
      <ToastRegion queue={toasts} />
    </main>
  );
}

/** A day and a start time, in the browser's language. */
function GalleryDates() {
  const [day, setDay] = useState("2026-11-21");
  const [start, setStart] = useState("2026-11-21T18:30");
  return (
    <>
      <DateField label="From" value={day} onChange={setDay} className="w-40" />
      <DateField
        label="Start"
        granularity="minute"
        value={start}
        onChange={setStart}
        isRequired
        className="w-48"
      />
    </>
  );
}

/** A label's colour, as the workspace lets a reader choose it. */
function LabelColour() {
  const [color, setColor] = useState("#E5484D");
  return (
    <PopoverTrigger>
      <Button>
        <span aria-hidden className="size-3" style={{ backgroundColor: color }} />
        Nodule
      </Button>
      <Popover title="Colour of Nodule">
        <ColorPicker
          value={color}
          onChange={setColor}
          label="Hexadecimal"
          swatchesLabel="Palette"
        />
      </Popover>
    </PopoverTrigger>
  );
}
