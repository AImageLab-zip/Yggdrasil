/**
 * Test harness for annotation-type components (`@yggdrasil/plugin-api/testing`): renders a type's
 * input or config editor with live state inside an `IntlProvider`: English, or the language and
 * messages a test gives (a catalog plugin's own catalogs, as the app merges them, 1.10.0).
 */
import { render } from "@testing-library/react";
import { useState } from "react";
import { IntlProvider } from "react-intl";
import { vi } from "vitest";
import type { AnnotationTypePlugin, TextLookup } from "../src/annotation-type.ts";
import { type AnnotationServices, AnnotationServicesContext } from "../src/services.ts";

/** Shows plaintext names as they are and encrypted ones as "Encrypted name". */
export const testText: TextLookup = (name) => (typeof name === "string" ? name : "Encrypted name");

/** The interface language and the messages a test renders with (English, none, by default). */
export interface TestIntl {
  readonly locale: string;
  readonly messages?: Readonly<Record<string, string>>;
}

/** Renders `type.input` labelled "Field"; returns the `onChange` spy. */
export function renderInput<Body, Config>(
  type: AnnotationTypePlugin<Body, Config>,
  config: Config,
  options: {
    required?: boolean;
    errorMessage?: string;
    initial?: Body;
    disabled?: boolean;
    /** The host's services: what a task panel gives attachments, temporal and signal types. */
    services?: AnnotationServices;
    /** The control's reports of the item it is on (1.10.0). */
    onItemFocus?: (item: string | undefined) => void;
    /** Answers processors propose (1.13.0). */
    proposed?: readonly Body[];
    /** The host's hint for the empty field (1.14.0). */
    placeholder?: string;
    /** Whether the host's number keys act on the field (1.17.0). */
    takesKeys?: boolean;
    intl?: TestIntl;
  } = {},
) {
  const onChange = vi.fn<(value: Body | undefined) => void>();
  const Input = type.input;
  if (!Input) throw new Error(`${type.id} has no input`);
  // An arrow, not a hoisted function, so the check above narrows `Input` inside it.
  const Host = () => {
    const [value, setValue] = useState<Body | undefined>(options.initial);
    return (
      <Input
        config={config}
        value={value}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
        label="Field"
        required={options.required ?? false}
        disabled={options.disabled}
        errorMessage={options.errorMessage}
        text={testText}
        {...(options.onItemFocus && { onItemFocus: options.onItemFocus })}
        {...(options.proposed && { proposed: options.proposed })}
        {...(options.takesKeys !== undefined && { takesKeys: options.takesKeys })}
        {...(options.placeholder !== undefined && { placeholder: options.placeholder })}
      />
    );
  };
  render(
    <IntlProvider
      locale={options.intl?.locale ?? "en"}
      defaultLocale="en"
      messages={options.intl?.messages}
    >
      <AnnotationServicesContext.Provider value={options.services ?? {}}>
        <Host />
      </AnnotationServicesContext.Provider>
    </IntlProvider>,
  );
  return onChange;
}

/** Renders `type.configEditor`; returns the `onChange` spy. */
export function renderEditor<Body, Config>(
  type: AnnotationTypePlugin<Body, Config>,
  initial: Config,
  options: { intl?: TestIntl } = {},
) {
  const onChange = vi.fn<(value: Config) => void>();
  const Editor = type.configEditor;
  if (!Editor) throw new Error(`${type.id} has no config editor`);
  const Host = () => {
    const [value, setValue] = useState(initial);
    return (
      <Editor
        value={value}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
        text={testText}
      />
    );
  };
  render(
    <IntlProvider
      locale={options.intl?.locale ?? "en"}
      defaultLocale="en"
      messages={options.intl?.messages}
    >
      <Host />
    </IntlProvider>,
  );
  return onChange;
}
