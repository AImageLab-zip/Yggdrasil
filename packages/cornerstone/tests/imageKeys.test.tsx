// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useShortcutList, WorkspaceShell } from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it } from "vitest";
import { windowPresets } from "../src/stack.ts";
import { useImageKeys } from "../src/WindowPresets.tsx";

afterEach(cleanup);

let keys: Record<string, string> = {};

/** A viewer's image keys, and what the shortcut registry holds of them. */
function Viewer() {
  useImageKeys({
    enabled: true,
    group: "Volume",
    presets: windowPresets("CT"),
    onApply: () => {},
    invert: () => {},
  });
  keys = Object.fromEntries(
    useShortcutList()
      .filter(({ id }) => id.startsWith("window."))
      .map(({ id, keys }) => [id, keys]),
  );
  return null;
}

function renderViewer(annotating: boolean) {
  render(
    <IntlProvider locale="en">
      <WorkspaceShell
        header={null}
        worklist={null}
        taskPanel={null}
        annotate={{ active: annotating, onChange: () => {} }}
      >
        <Viewer />
      </WorkspaceShell>
    </IntlProvider>,
  );
}

describe("the image keys", () => {
  it("are the plain digits and I in view mode", () => {
    renderViewer(false);
    expect(keys["window.preset-1"]).toBe("1");
    expect(keys["window.preset-2"]).toBe("2");
    expect(keys["window.invert"]).toBe("i");
  });

  it("move under Alt in annotation mode, where the digits pick labels and I interpolates", () => {
    renderViewer(true);
    expect(keys["window.preset-1"]).toBe("alt+1");
    expect(keys["window.preset-2"]).toBe("alt+2");
    expect(keys["window.invert"]).toBe("alt+i");
  });
});
