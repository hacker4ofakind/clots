# Claritee components

Generated from the checker's catalog by `pnpm run gen:components`; do not edit by hand. Every example below passes the checker in a Clapboard (a Clapboard also needs one `Title { … }`, which the examples leave out except where they show it).

## Attributes every component takes

- style (spacing): `p` `px` `py` `pt` `pr` `pb` `pl` `m` `mx` `my` `mt` `mr` `mb` `ml` `sx` `sy` `gap`
- style (border): `b` `bx` `by` `bt` `br` `bb` `bl`
- flag: `row` `column` `wrap` `justify-start` `justify-center` `justify-end` `justify-between` `justify-around` `justify-evenly` `items-start` `items-center` `items-end` `items-stretch` `items-baseline`
- value: `grid-cols` `grid-rows` `hoverStyle` `activeStyle`
- style (size): `w` `h` `max-w`
- style (z): `z`
- style (color): `bg` `fg`
- event: `click` `hover` `change` `submit` `focus` `blur`
- `gap` is the space between children, `sx` across and `sy` down; `z=2` sets the stacking order (a whole number from -10 to 50). There is no radius attribute: Card, Table, Accordion, Alert, Image and File take concentric corners, and Button, Input, Select, Checkbox, Switch, Badge and the tab list keep one fixed radius.
- Flags of which one may be given: `row` | `column`; `justify-start` | `justify-center` | `justify-end` | `justify-between` | `justify-around` | `justify-evenly`; `items-start` | `items-center` | `items-end` | `items-stretch` | `items-baseline`

In the lists below, bracketed words are flags of which one may be given, a bare word is a flag, `name=` takes a value and `name=*` is required.

## Components for widgets and Clapboards

### `Card`

A bordered surface. `flat` removes border, shadow and background: it groups without a card in a card.

Attributes: flat

```claritee
Card { H2 { Totals } Text { Three open. } }
```

### `List`

A list of `Item`s; `ordered` numbers them.

Attributes: ordered

```claritee
List { Item { First } Item { Second } }
```

### `Item`

A child of List, Select and Options (value), Tabs and Accordion (title), Menu and Crumb, Resizable (size, a percentage).

Attributes: value= title= size= disabled

```claritee
Tabs {
  Item title=Details { Text { More here. } }
  Item title=History { Text { Earlier changes. } }
}
```

### `Accordion`

Sections that open one at a time; children are `Item title=… { … }`.

```claritee
Accordion { Item title=Why { Because. } Item title=When { Soon. } }
```

### `Tabs`

Tabs; children are `Item title=… { … }`; `value` is the open tab's title.

Attributes: value=

```claritee
Tabs { Item title=One { Text { First. } } Item title=Two { Text { Second. } } }
```

### `Progress`

A bar from 0 to 100.

Attributes: value=

```claritee
Progress value=40
```

### `H1`

Main heading. Never skip a level.

```claritee
H1 { Q3 plan }
```

### `H2`

Section heading.

```claritee
H2 { Costs }
```

### `H3`

Subsection heading.

```claritee
H3 { Hosting }
```

### `Desc`

Muted text, only where the meaning is not obvious.

```claritee
Desc { Updated 5 minutes ago }
```

### `Text`

A paragraph.

```claritee
Text { Both options work. The cheaper one is louder. }
```

### `Kbd`

A keyboard key.

```claritee
Text { Press Kbd { Ctrl } to continue. }
```

### `Badge`

A status, and rarely. Flags: default secondary destructive outline.

Attributes: [default|secondary|destructive|outline]

```claritee
Badge secondary { Draft }
```

### `Stat`

A figure that is the point, with its label (and a change).

Attributes: label= delta=

```claritee
Stat label="Open issues" delta=-3 { 12 }
```

### `Alert`

A real warning only. Flags: default destructive.

Attributes: [default|destructive] title=

```claritee
Alert destructive title="Payment failed" { Card ending 4242 was declined. }
```

### `Code`

A code block, never for a draft or email (use `Text`). Kept as written: braces must balance or be backslash-escaped. `diff` shows added and removed lines.

Attributes: lang= diff

```claritee
Code lang=ts { const total = a + b; }
```

### `Label`

The name of the input after it. A submit uses it as the input's name.

```claritee
Label { Budget }
```

### `Button`

Flags: primary (default) secondary ghost destructive outline; sm lg; icon (icon only, give it label=Name); submit (sends the widget's inputs to the Clot); disabled. Handler: click.

Attributes: [primary|secondary|ghost|destructive|outline] [sm|lg] icon submit disabled label=

```claritee
count = reactful(0);
Button secondary sm click=count++ { Add one }
Text { Clicked [count] times. }
```

### `Input`

Text field. Attributes: name placeholder value type (text number email url tel); flags multiline required disabled. Handler change (the new text is `value`).

Attributes: name= placeholder= value= type= multiline required disabled

```claritee
Input name=email type=email placeholder=you@example.com
```

### `Select`

A dropdown; children are `Item value=… { label }`. Handler change.

Attributes: name= value= placeholder= disabled

```claritee
Select name=plan { Item value=free { Free } Item value=pro { Pro } }
```

### `Checkbox`

A checkbox; the child text is its label and name. Handler change (`value` is true or false).

Attributes: name= checked= disabled

```claritee
Checkbox name=terms { I agree }
```

### `Switch`

An on/off switch; the child text is its label and name. Handler change.

Attributes: name= checked= disabled

```claritee
Switch name=alerts { Email me }
```

### `Slider`

A number between min (0) and max (100). Handler change.

Attributes: name= value= min= max= step= disabled

```claritee
Slider name=volume min=0 max=10 value=3
```

### `Options`

Choices; children are `Item value=… { label }`. Flags: radio (default, one of a list), switch (a row of buttons, one), check (a row of buttons, several). Handler change.

Attributes: [radio|switch|check] name= value=

```claritee
Options switch name=size value=m { Item value=s { S } Item value=m { M } Item value=l { L } }
```

### `Calendar`

A month to pick a date from (YYYY-MM-DD). `picker` turns it into a field that opens the calendar. Handler change.

Attributes: name= value= picker min= max=

```claritee
Calendar picker name=deadline
```

### `Chart`

Flags: line (default) bar area pie radar. `data` is a list of objects, `x` the field on the axis (the label of a pie slice), `y` the field or fields joined with `+`.

Attributes: [line|bar|area|pie|radar] data=* x=* y=* title=

```claritee
rows = [{ month: "Jan", sales: 4 }, { month: "Feb", sales: 7 }];
Chart bar data=[rows] x=month y=sales
```

### `Table`

Sortable and filterable. `data` is a list of objects; `columns` names the fields to show, joined with `+` (all, when left out), and is also the heading text: write it as it should read (`columns=Name+Price`); a field is found whatever its case.

Attributes: data=* columns=

```claritee
rows = [{ name: "Pi", price: 80 }, { name: "NUC", price: 220 }];
Table data=[rows] columns=Name+Price
```

### `Image`

A picture from an https address, or `src=~/a.png` (PNG, JPEG, WebP, GIF, 10 MB) in a reply; assets/ in a Clapboard. Child text is the alt.

Attributes: src=*

```claritee
Image src=https://example.com/a.png w=64 { A photo of the office }
```

### `File`

A file from your container for the user to download (~/… or absolute, at most 100 MB). The child text replaces the name. Files next to each other share one card.

Attributes: path=*

```claritee
File path=~/exports/issues.csv
```

### `ClapboardLink`

A card that opens one of your Clapboards; it shows the Clapboard's title.

Attributes: to=* clot=

```claritee
ClapboardLink to=issue-tracker
```

## Components for Clapboards only

### `Title`

Sets the Clapboard's title and its link's label. Required, once. It is metadata: the page header shows it and nothing is drawn in the body, so do not repeat it as an `H1`.

```claritee
Title { Issue tracker }
```

### `Menu`

A menu bar at the top left; each `Item title=…` is a menu whose child `Item`s are its entries, each with click.

```claritee
Toast
Menu {
  Item title=File {
    Item click=toast("Reloaded") { Reload }
  }
}
```

### `Crumb`

A breadcrumb; the last `Item` is the current page. An Item with click is a link.

```claritee
page = reactful(0);
Crumb { Item click=page=0 { Home } Item { Settings } }
```

### `Drawer`

A panel from the side. Flags: left right (default). `open` is true or a variable; `close` runs when the user closes it.

Attributes: [left|right] open= title= close=

```claritee
menu = reactful(false);
Button click=menu=true { Open }
Drawer right open=[menu] close=menu=false title=Menu { Text { Hi. } }
```

### `Dialog`

A dialog. `open` is true or a variable; `close` runs when the user closes it.

Attributes: open= title= close=

```claritee
sure = reactful(false);
Button destructive click=sure=true { Delete }
Dialog open=[sure] close=sure=false title="Delete this?" { Button destructive click=sure=false { Delete } }
```

### `Toast`

Where toasts appear (flags top, bottom). Needed once to use `toast("Saved")` in a handler.

Attributes: [top|bottom]

```claritee
Toast bottom
Button click=toast("Saved") { Save }
```

### `Tooltip`

Wraps one thing with a hint on hover. Desktop only: never the only place information lives.

Attributes: tip=*

```claritee
Tooltip tip="Copy link" { Button ghost icon { @copy } }
```

### `Paginate`

Page numbers. Handler change (the new page is `value`).

Attributes: page= pages=*

```claritee
page = reactful(1);
Paginate page=[page] pages=5 change=page=value
```

### `Spinner`

For an action that is running, never for loading data (use a skeleton).

Attributes: [sm|lg]

```claritee
Spinner sm
```

### `Resizable`

Panels with a drag handle; each `Item size=<percent>` is a panel.

Attributes: vertical

```claritee
Resizable { Item size=30 { Text { Left } } Item size=70 { Text { Right } } }
```

### `Empty`

An empty state: what will appear here and how to add the first.

Attributes: title=

```claritee
Empty title="No tasks yet" { Text { Tasks you add show up here. } }
```
