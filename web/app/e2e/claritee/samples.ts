/** One sample of every component of the catalog, for the test gallery and for the lint check of the samples themselves. */
export const SAMPLES: Record<string, { scope: "inline" | "clapboard"; source: string }> = {
  card: {
    scope: "inline",
    source: `Card {
  H2 { Totals }
  Desc { Three open, one blocked. }
  Text { Both options work. The cheaper one is louder. }
}`,
  },
  headings: { scope: "inline", source: "H1 { First }\nH2 { Second }\nH3 { Third }\nText { Body text with **bold**, *italic*, `code` and a [link](https://example.com). }" },
  counter: {
    scope: "inline",
    source: `counter = reactful(2);
Card px=8 fg=muted-foreground {
  H1 { Example Widget }
  Desc { Click the button. Current count: [counter] }
  Button click=counter++ { Click me }
}`,
  },
  buttons: {
    scope: "inline",
    source: `Card {
  Card flat row sx=2 wrap {
    Button { Primary }
    Button secondary { Secondary }
    Button ghost { Ghost }
    Button outline { Outline }
    Button destructive { Delete }
    Button sm { Small }
    Button lg { Large }
    Button icon outline label=Add { @plus }
  }
}`,
  },
  inputs: {
    scope: "inline",
    source: `Card {
  H3 { Inputs }
  Label { Name }
  Input placeholder="Your name"
  Label { Notes }
  Input multiline placeholder="Anything else"
  Checkbox name=terms { I agree }
  Switch name=alerts { Email me }
  Label { Volume }
  Slider min=0 max=10 value=3
  Select name=plan placeholder="Pick a plan" { Item value=free { Free } Item value=pro { Pro } }
  Options name=size value=m { Item value=s { Small } Item value=m { Medium } Item value=l { Large } }
  Options switch name=tone value=a { Item value=a { Calm } Item value=b { Loud } }
  Options check name=extras { Item value=x { Extra cheese } Item value=y { Extra salsa } }
}`,
  },
  form: {
    scope: "inline",
    source: `Card px=4 {
  H3 { Plan }
  Label { Budget }
  Input type=number name=Budget
  Label { Ship by }
  Calendar picker name="Ship by"
  Button submit { Send }
}`,
  },
  radii: {
    scope: "inline",
    source: `Card px=4 {
  Button { Inside a padded card }
}
Card flat {
  Card {
    Button { Inside a flat card, in a card }
  }
}`,
  },
  colours: {
    scope: "inline",
    source: `Card flat row sx=2 {
  Text bg=blue-700/20 fg=foreground px=3 py=1 { Twenty percent blue }
  Text bg=primary fg=primary-foreground px=3 py=1 { Theme primary }
  Text bg=muted b=2+red-700 px=3 py=1 hoverStyle="bg=primary/10" { Border and hover }
}`,
  },
  tabs: {
    scope: "inline",
    source: `Tabs {
  Item title=One { Text { First tab. } }
  Item title=Two { Text { Second tab. } }
}
Accordion {
  Item title=Why { Text { Because. } }
  Item title=When { Text { Soon. } }
}`,
  },
  display: {
    scope: "inline",
    source: `Card {
  Progress value=40
  Text { Press Kbd { Ctrl } to continue. }
  Row
  Badge secondary { Draft }
  Stat label="Open issues" delta=-3 { 12 }
  Alert title="Heads up" { Something needs a look. }
  Alert destructive title="Payment failed" { The card was declined. }
  List { Item { First } Item { Second } }
  Calendar name=day
}
comp Row { Text { A component, used before it is drawn. } }`,
  },
  code: {
    scope: "inline",
    source: `Code lang=ts {
  const total = items.reduce((sum, i) => sum + i.price, 0);
  console.log({ total });
}
Code diff {
  @@ -1,2 +1,2 @@
  -const a = 1;
  +const a = 2;
}`,
  },
  charts: {
    scope: "inline",
    source: `rows = [{ month: "Jan", sales: 4, cost: 2 }, { month: "Feb", sales: 7, cost: 3 }, { month: "Mar", sales: 5, cost: 4 }];
Chart line data=[rows] x=month y=sales+cost
Chart bar data=[rows] x=month y=sales
Chart area data=[rows] x=month y=sales
Chart pie data=[rows] x=month y=sales
Chart radar data=[rows] x=month y=sales+cost`,
  },
  table: {
    scope: "inline",
    source: `rows = [{ name: "Pi", price: 80 }, { name: "NUC", price: 220 }, { name: "Mac mini", price: 600 }];
Table data=[rows] columns=name+price`,
  },
  image: { scope: "inline", source: "Image src=https://example.com/a.png w=64 { A photo of the office }" },
  files: {
    scope: "inline",
    source: `File path=~/exports/issues.csv
File path=~/exports/report.pdf { Q3 report }
File path=~/exports/missing.zip`,
  },
  single_file: { scope: "inline", source: "File path=~/exports/issues.csv" },
  loops: {
    scope: "inline",
    source: `tasks = [{ name: "Xero", done: false }, { name: "Sidebar", done: true }];
Card {
  [for t, i in tasks { Text { [i + 1]. [t.name] [t.done ? Badge { Done } : Badge outline { Waiting }] } }]
  [tasks.length > 3 && Desc { Showing the first three. }]
}`,
  },
  errors: {
    scope: "inline",
    source: `Card {
  Text { Before }
  Text { [nothing.here] }
  Text { After }
}`,
  },
  clapboard: {
    scope: "clapboard",
    source: `Title { Gallery }
H1 { Page }
Text { A whole page. }`,
  },
  clapboard_parts: {
    scope: "clapboard",
    source: `Title { Parts }
menu = reactful(false);
sure = reactful(false);
page = reactful(1);
Toast bottom
Menu { Item title=File { Item click=toast("Reloaded") { Reload } Item { Print } } Item title=Help { Item { About } } }
Crumb { Item click=page=1 { Home } Item { Settings } }
Card {
  Card flat row sx=2 wrap {
    Button click=menu=true { Open the drawer }
    Button destructive click=sure=true { Delete }
    Tooltip tip="Copy link" { Button ghost icon label=Copy { @copy } }
    Spinner sm
  }
}
Paginate page=[page] pages=5 change=page=value
Resizable { Item size=30 { Text { Left } } Item size=70 { Text { Right } } }
Empty title="No tasks yet" { Text { Tasks you add show up here. } }
Drawer right open=[menu] close=menu=false title=Menu { Text { Hi. } }
Dialog open=[sure] close=sure=false title=Delete? { Button destructive click=sure=false { Delete } }`,
  },
};

/** What the stored copies of the files named in the samples look like. */
export const SAMPLE_FILES: Record<string, { id: string; name: string; size: number }> = {
  "~/exports/issues.csv": { id: "file-1", name: "issues.csv", size: 4812 },
  "~/exports/report.pdf": { id: "file-2", name: "report.pdf", size: 2_100_000 },
};
