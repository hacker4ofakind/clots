import { catalog } from "@clots/claritee";

/** Examples that need something around them to stand alone (a variable they use, the parent they sit in). */
export const EXAMPLES: Record<string, string> = {
  Item: 'Tabs {\n  Item title=Details { Text { More here. } }\n  Item title=History { Text { Earlier changes. } }\n}',
  Button: "count = reactful(0);\nButton secondary sm click=count++ { Add one }\nText { Clicked [count] times. }",
  Menu: 'Toast\nMenu {\n  Item title=File {\n    Item click=toast("Reloaded") { Reload }\n  }\n}',
  Drawer: 'menu = reactful(false);\nButton click=menu=true { Open }\nDrawer right open=[menu] close=menu=false title=Menu { Text { Hi. } }',
  Dialog: 'sure = reactful(false);\nButton destructive click=sure=true { Delete }\nDialog open=[sure] close=sure=false title="Delete this?" { Button destructive click=sure=false { Delete } }',
  Paginate: "page = reactful(1);\nPaginate page=[page] pages=5 change=page=value",
  Crumb: "page = reactful(0);\nCrumb { Item click=page=0 { Home } Item { Settings } }",
  Toast: 'Toast bottom\nButton click=toast("Saved") { Save }',
};

/** The example of a component as it appears in the skill. */
export const exampleOf = (name: string): string => EXAMPLES[name] ?? catalog[name]!.example;

