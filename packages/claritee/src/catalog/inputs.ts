import type { ComponentSpec } from "./types";

const str = { kind: "value", type: "string" } as const;
const num = { kind: "value", type: "number" } as const;
const bool = { kind: "value", type: "boolean" } as const;
const flag = { kind: "flag" } as const;
const anyValue = { kind: "value", type: "any" } as const;

/** Buttons and inputs. An input's value goes to the Clot when a `Button submit` is pressed. */
export const inputComponents: Record<string, ComponentSpec> = {
  Button: {
    scope: "base",
    attrs: { icon: flag, submit: flag, disabled: flag, label: str },
    variantGroups: [["primary", "secondary", "ghost", "destructive", "outline"], ["sm", "lg"]],
    children: "text",
    doc: "Flags: primary (default) secondary ghost destructive outline; sm lg; icon (icon only, give it label=Name); submit (sends the widget's inputs to the Clot); disabled. Handler: click.",
    example: "Button secondary sm click=count++ { Add one }",
  },
  Input: {
    scope: "base",
    attrs: { name: str, placeholder: str, value: anyValue, type: { kind: "value", type: "string", values: ["text", "number", "email", "url", "tel"] }, multiline: flag, required: flag, disabled: flag },
    variantGroups: [],
    children: "none",
    input: true,
    doc: "Text field. Attributes: name placeholder value type (text number email url tel); flags multiline required disabled. Handler change (the new text is `value`).",
    example: "Input name=email type=email placeholder=you@example.com",
  },
  Select: {
    scope: "base",
    attrs: { name: str, value: anyValue, placeholder: str, disabled: flag },
    variantGroups: [],
    children: "items",
    input: true,
    doc: "A dropdown; children are `Item value=… { label }`. Handler change.",
    example: "Select name=plan { Item value=free { Free } Item value=pro { Pro } }",
  },
  Checkbox: {
    scope: "base",
    attrs: { name: str, checked: bool, disabled: flag },
    variantGroups: [],
    children: "text",
    input: true,
    doc: "A checkbox; the child text is its label and name. Handler change (`value` is true or false).",
    example: "Checkbox name=terms { I agree }",
  },
  Switch: {
    scope: "base",
    attrs: { name: str, checked: bool, disabled: flag },
    variantGroups: [],
    children: "text",
    input: true,
    doc: "An on/off switch; the child text is its label and name. Handler change.",
    example: "Switch name=alerts { Email me }",
  },
  Slider: {
    scope: "base",
    attrs: { name: str, value: num, min: num, max: num, step: num, disabled: flag },
    variantGroups: [],
    children: "none",
    input: true,
    doc: "A number between min (0) and max (100). Handler change.",
    example: "Slider name=volume min=0 max=10 value=3",
  },
  Options: {
    scope: "base",
    attrs: { name: str, value: anyValue },
    variantGroups: [["radio", "switch", "check"]],
    children: "items",
    input: true,
    doc: "Choices; children are `Item value=… { label }`. Flags: radio (default, one of a list), switch (a row of buttons, one), check (a row of buttons, several). Handler change.",
    example: "Options switch name=size value=m { Item value=s { S } Item value=m { M } Item value=l { L } }",
  },
  Calendar: {
    scope: "base",
    attrs: { name: str, value: str, picker: flag, min: str, max: str },
    variantGroups: [],
    children: "none",
    input: true,
    doc: "A month to pick a date from (YYYY-MM-DD). `picker` turns it into a field that opens the calendar. Handler change.",
    example: "Calendar picker name=deadline",
  },
};
