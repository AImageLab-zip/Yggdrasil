import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { describe, expect, test, vi } from "vitest";
import {
  Badge,
  Button,
  Cell,
  Checkbox,
  Column,
  Dialog,
  DialogTrigger,
  DropZone,
  droppedFiles,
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
  meterTone,
  ProgressBar,
  Row,
  Select,
  SelectItem,
  Spinner,
  Tab,
  TabList,
  Table,
  TableBody,
  TableHeader,
  TabPanel,
  Tabs,
  TextField,
  ToastQueue,
  ToastRegion,
} from "../src/index.ts";
import { expectNoAxeViolations } from "./axe.ts";

describe("Button", () => {
  test("renders every variant, presses, passes data-guide and merges className last", async () => {
    const onPress = vi.fn();
    render(
      <>
        <Button variant="primary" onPress={onPress} data-guide="save" className="px-8">
          Save
        </Button>
        <Button variant="secondary">Cancel</Button>
        <Button variant="ghost">More</Button>
        <Button variant="danger">Delete</Button>
        <Button isDisabled>Disabled</Button>
      </>,
    );
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.getAttribute("data-guide")).toBe("save");
    expect(save.className).toContain("px-8");
    expect(save.className).not.toContain("px-control-x");
    await userEvent.click(save);
    expect(onPress).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Disabled" })).toHaveProperty("disabled", true);
    await expectNoAxeViolations();
  });
});

describe("DropZone", () => {
  test("walks dropped folders to their files", async () => {
    const file = (name: string) => ({
      kind: "file" as const,
      type: "",
      name,
      getFile: async () => new File(["x"], name),
      getText: async () => "x",
    });
    const folder = (name: string, entries: unknown[]) => ({
      kind: "directory" as const,
      name,
      async *getEntries() {
        for (const entry of entries) yield entry as never;
      },
    });
    const files = await droppedFiles([
      file("a.dcm"),
      folder("study", [file("b.dcm"), folder("series", [file("c.dcm")])]),
      { kind: "text", types: new Set(["text/plain"]), getText: async () => "" },
    ]);
    expect(files.map(({ file, path }) => [file.name, path])).toEqual([
      ["a.dcm", "a.dcm"],
      ["b.dcm", "study/b.dcm"],
      ["c.dcm", "study/series/c.dcm"],
    ]);
  });

  test("holds its prompt and pickers and passes data-guide", async () => {
    const { container } = render(
      <DropZone onFiles={() => {}} aria-label="Files" data-guide="upload-drop">
        <p>Drop files here</p>
        <Button>Choose files</Button>
      </DropZone>,
    );
    expect(container.querySelector('[data-guide="upload-drop"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Choose files" })).toBeTruthy();
    await expectNoAxeViolations();
  });
});

describe("IconButton", () => {
  test("is named by its label and hides the icon", async () => {
    render(
      <>
        <IconButton label="Add series" icon={Plus} data-guide="add" />
        <IconButton label="Delete" icon={Trash2} variant="danger" />
      </>,
    );
    const add = screen.getByRole("button", { name: "Add series" });
    expect(add.getAttribute("data-guide")).toBe("add");
    expect(add.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    await expectNoAxeViolations();
  });
});

describe("TextField", () => {
  test("labels the input, describes it and shows errors", async () => {
    render(
      <>
        <TextField label="Email" description="Sign-in codes go here." data-guide="email" />
        <TextField label="Series UID" mono isInvalid errorMessage="Not a UID." />
      </>,
    );
    const email = screen.getByRole("textbox", { name: "Email" });
    expect(email.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.querySelector('[data-guide="email"]')).not.toBeNull();
    const uid = screen.getByRole("textbox", { name: "Series UID" });
    expect(uid.className).toContain("font-mono");
    expect(uid.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Not a UID.")).toBeDefined();
    await userEvent.type(email, "a@example.org");
    expect((email as HTMLInputElement).value).toBe("a@example.org");
    await expectNoAxeViolations();
  });
});

describe("Checkbox", () => {
  test("toggles and supports the indeterminate state", async () => {
    render(
      <>
        <Checkbox data-guide="consent">Required</Checkbox>
        <Checkbox isIndeterminate>Some sites</Checkbox>
      </>,
    );
    const required = screen.getByRole("checkbox", { name: "Required" });
    await userEvent.click(required);
    expect((required as HTMLInputElement).checked).toBe(true);
    expect(document.querySelector('[data-guide="consent"]')).not.toBeNull();
    expect(
      (screen.getByRole("checkbox", { name: "Some sites" }) as HTMLInputElement).indeterminate,
    ).toBe(true);
    await expectNoAxeViolations();
  });
});

describe("Dialog", () => {
  test("opens a labelled modal dialog", async () => {
    render(
      <DialogTrigger>
        <Button>Open</Button>
        <Modal data-guide="confirm">
          <Dialog title="Delete project">
            {({ close }) => (
              <Button variant="danger" onPress={close}>
                Delete
              </Button>
            )}
          </Dialog>
        </Modal>
      </DialogTrigger>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog", { name: "Delete project" });
    expect(document.querySelector('[data-guide="confirm"]')).not.toBeNull();
    await expectNoAxeViolations();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(dialog.isConnected).toBe(false);
  });
});

describe("Menu", () => {
  test("opens a menu of items", async () => {
    render(
      <MenuTrigger>
        <Button>Actions</Button>
        <Menu data-guide="actions">
          <MenuItem id="rename">Rename</MenuItem>
          <MenuItem id="delete" danger>
            Delete
          </MenuItem>
        </Menu>
      </MenuTrigger>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions" }));
    expect(screen.getByRole("menu")).toBeDefined();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    expect(document.querySelector('[data-guide="actions"]')).not.toBeNull();
    await expectNoAxeViolations();
  });
});

describe("Select", () => {
  test("labels the trigger and lists options", async () => {
    render(
      <Select label="Modality" placeholder="Choose" data-guide="modality">
        <SelectItem id="ct">CT</SelectItem>
        <SelectItem id="mr">MR</SelectItem>
      </Select>,
    );
    expect(document.querySelector('[data-guide="modality"]')).not.toBeNull();
    await expectNoAxeViolations();
    await userEvent.click(screen.getByRole("button", { name: /Modality/ }));
    expect(screen.getAllByRole("option")).toHaveLength(2);
    await expectNoAxeViolations();
  });

  test("shows the selection tick unless the items hide it", async () => {
    render(
      <>
        <Select label="Modality" defaultSelectedKey="ct">
          <SelectItem id="ct">CT</SelectItem>
          <SelectItem id="mr">MR</SelectItem>
        </Select>
        <Select label="Task" defaultSelectedKey="mask">
          <SelectItem id="mask" hideCheck>
            Mask
          </SelectItem>
          <SelectItem id="box" hideCheck>
            Box
          </SelectItem>
        </Select>
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: /Modality/ }));
    expect(screen.getByRole("option", { name: "CT" }).querySelector("svg")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: /Task/ }));
    const selected = screen.getByRole("option", { name: "Mask" });
    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect(selected.querySelector("svg")).toBeNull();
  });
});

describe("Tabs", () => {
  test("selects tabs and shows their panels", async () => {
    render(
      <Tabs data-guide="tabs">
        <TabList aria-label="Project">
          <Tab id="data">Data</Tab>
          <Tab id="members">Members</Tab>
        </TabList>
        <TabPanel id="data">Data panel</TabPanel>
        <TabPanel id="members">Members panel</TabPanel>
      </Tabs>,
    );
    expect(screen.getByRole("tabpanel").textContent).toBe("Data panel");
    await userEvent.click(screen.getByRole("tab", { name: "Members" }));
    expect(screen.getByRole("tabpanel").textContent).toBe("Members panel");
    expect(document.querySelector('[data-guide="tabs"]')).not.toBeNull();
    await expectNoAxeViolations();
  });
});

describe("Table", () => {
  test("renders rows and moves between cells with the keyboard", async () => {
    render(
      <Table aria-label="Events" data-guide="table">
        <TableHeader>
          <Column isRowHeader>Action</Column>
          <Column>When</Column>
        </TableHeader>
        <TableBody renderEmptyState={() => "None"}>
          <Row id="a">
            <Cell>project.create</Cell>
            <Cell>today</Cell>
          </Row>
          <Row id="b">
            <Cell>member.invite</Cell>
            <Cell>yesterday</Cell>
          </Row>
        </TableBody>
      </Table>,
    );
    expect(screen.getByRole("grid", { name: "Events" })).toBeDefined();
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByRole("rowheader", { name: "project.create" })).toBeDefined();
    await userEvent.tab();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("member.invite");
    expect(document.querySelector('[data-guide="table"]')).not.toBeNull();
    await expectNoAxeViolations();
  });

  test("shows the empty state", () => {
    render(
      <Table aria-label="Events">
        <TableHeader>
          <Column isRowHeader>Action</Column>
        </TableHeader>
        <TableBody renderEmptyState={() => "No events"}>{[]}</TableBody>
      </Table>,
    );
    expect(screen.getByText("No events")).toBeDefined();
    // Text becomes the shared empty state (announced politely).
    expect(screen.getByRole("status").textContent).toBe("No events");
  });
});

describe("sortable Table", () => {
  function Sortable() {
    const [sort, setSort] = useState<{
      column: string | number;
      direction: "ascending" | "descending";
    }>({ column: "name", direction: "ascending" });
    const rows = [
      { id: "a", name: "alpha", size: 3 },
      { id: "b", name: "beta", size: 1 },
    ].sort((x, y) => {
      const key = sort.column as "name" | "size";
      const order = x[key] < y[key] ? -1 : x[key] > y[key] ? 1 : 0;
      return sort.direction === "ascending" ? order : -order;
    });
    return (
      <Table aria-label="Files" sortDescriptor={sort} onSortChange={setSort}>
        <TableHeader>
          <Column id="name" isRowHeader allowsSorting>
            Name
          </Column>
          <Column id="size" allowsSorting>
            Size
          </Column>
        </TableHeader>
        <TableBody items={rows}>
          {(row) => (
            <Row id={row.id}>
              <Cell>{row.name}</Cell>
              <Cell>{row.size}</Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    );
  }

  test("sorts by the pressed column and shows the direction", async () => {
    render(<Sortable />);
    const names = () => screen.getAllByRole("rowheader").map((cell) => cell.textContent);
    expect(names()).toEqual(["alpha", "beta"]);
    const size = screen.getByRole("columnheader", { name: "Size" });
    expect(size.getAttribute("aria-sort")).toBe("none");
    await userEvent.click(size);
    expect(size.getAttribute("aria-sort")).toBe("ascending");
    expect(names()).toEqual(["beta", "alpha"]);
    await userEvent.click(size);
    expect(size.getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["alpha", "beta"]);
    await expectNoAxeViolations();
  });
});

describe("Meter", () => {
  test("reports its value and turns to warning and error near the limit", async () => {
    render(
      <>
        <Meter label="Storage" value={40} showValue data-guide="meter" />
        <Meter aria-label="Members" value={9} maxValue={10} />
        <Meter aria-label="Over quota" value={130} />
      </>,
    );
    const storage = screen.getByRole("meter", { name: "Storage" });
    expect(storage.getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByText("40%")).toBeDefined();
    const tones = [...document.querySelectorAll("[data-tone]")].map((el) =>
      el.getAttribute("data-tone"),
    );
    expect(tones).toEqual(["accent", "warn", "error"]);
    expect(meterTone(0.5)).toBe("accent");
    expect(meterTone(0.95, 0.9, 0.99)).toBe("warn");
    expect(document.querySelector('[data-guide="meter"]')).not.toBeNull();
    await expectNoAxeViolations();
  });
});

describe("Toast", () => {
  test("shows queued toasts with a named close button", async () => {
    const queue = new ToastQueue();
    render(<ToastRegion queue={queue} />);
    queue.add({ title: "Upload complete", description: "3 series", tone: "ok" });
    const toast = await screen.findByRole("alertdialog", { name: "Upload complete" });
    const close = screen.getByRole("button", { name: /\w+/ });
    expect(toast.contains(close)).toBe(true);
    await expectNoAxeViolations();
    await userEvent.click(close);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("Badge, Kbd, ProgressBar, Logo, Lockup", () => {
  test("render accessibly", async () => {
    render(
      <>
        {(["neutral", "ok", "warn", "error", "info"] as const).map((tone) => (
          <Badge key={tone} tone={tone} data-guide={`badge-${tone}`}>
            {tone}
          </Badge>
        ))}
        <Kbd data-guide="kbd">F</Kbd>
        <ProgressBar label="Upload" value={40} showValue data-guide="progress" />
        <ProgressBar aria-label="Decrypting" isIndeterminate />
        <Logo title="Yggdrasil" data-guide="logo" />
        <Logo />
        <Lockup data-guide="lockup" />
      </>,
    );
    expect(document.querySelectorAll("[data-guide^='badge-']")).toHaveLength(5);
    expect(screen.getByText("F").tagName).toBe("KBD");
    const progress = screen.getByRole("progressbar", { name: "Upload" });
    expect(progress.getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByText("40%")).toBeDefined();
    expect(screen.getByRole("progressbar", { name: "Decrypting" })).toBeDefined();
    expect(screen.getByRole("img", { name: "Yggdrasil" })).toBeDefined();
    expect(document.querySelector('[data-guide="lockup"]')?.textContent).toBe(
      "Yggdrasilby AImageLab",
    );
    for (const guide of ["kbd", "progress", "logo"]) {
      expect(document.querySelector(`[data-guide="${guide}"]`)).not.toBeNull();
    }
    await expectNoAxeViolations();
  });
});

describe("Spinner", () => {
  test("says what loads, and the bytes read inside a load progress", async () => {
    const { rerender } = render(<Spinner label="Loading the images…" data-guide="spinner" />);
    expect(screen.getByRole("status").textContent).toBe("Loading the images…");
    // A square whose edge a line runs round: a thin edge and a running accent line; big in
    // viewers by default; still and pulsing with reduced motion.
    const loader = document.querySelector('[data-part="loader"]');
    expect(loader?.getAttribute("aria-hidden")).toBe("true");
    expect(loader?.querySelectorAll("rect")).toHaveLength(2);
    expect(
      loader?.querySelectorAll("rect.animate-trace.motion-reduce\\:animate-none"),
    ).toHaveLength(1);
    expect(loader?.getAttribute("class")).toContain("motion-reduce:animate-pulse");
    expect(loader?.getAttribute("class")).toContain("size-11");
    expect(loader?.getAttribute("viewBox")).toBe("0 0 44 44");
    expect(document.querySelector('[data-part="ring"]')).toBeNull();
    // Without quips (pages, dialogs) the label is the visible line, and there is no quip.
    expect(screen.getByRole("status").className).not.toContain("sr-only");
    expect(document.querySelector('[data-part="quip"]')).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    const source: LoadProgressSource = {
      subscribe: () => () => {},
      get: () => PROGRESS,
      describe: ({ loaded, total }) => `${loaded} of ${total} bytes`,
    };
    rerender(
      <LoadProgressContext.Provider value={source}>
        <Spinner label="Loading the images…" data-guide="spinner" />
        <Spinner label="Loading the slide…" showProgress={false} />
      </LoadProgressContext.Provider>,
    );
    const bar = screen.getByRole("progressbar", { name: "Loading the images…" });
    expect(bar.getAttribute("aria-valuenow")).toBe("10");
    expect(bar.getAttribute("aria-valuetext")).toBe("10 of 40 bytes");
    // The bytes are the same strip as every other bar, a quarter of it.
    expect(bar.querySelector('[data-part="strip"] .strip-fill')?.getAttribute("style")).toContain(
      "--share: 0.25",
    );
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    await expectNoAxeViolations();
  });
});

const PROGRESS = { loaded: 10, total: 40 };
