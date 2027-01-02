---
name: dataviz
description: Use before making any chart, graph, dashboard or row of figures, in a reply, in a Clapboard, in a project's own code or as a picture. It covers whether a chart is needed, which form fits the question, how to prepare the numbers, colours and labels, and how to check the result.
---

# Charts that answer a question

## 1. Write the question down

One sentence: "Did sign-ups go up after the launch?" The chart's title is its answer, with the number that matters: "Sign-ups doubled in the week after launch". If you cannot write the sentence, ask for it or look at the data more.

Often no chart is needed. One number is a sentence or a figure in large type. Two or three are a sentence. Exact values people will look up are a table.

## 2. Pick the form

| The question | The form |
| --- | --- |
| How did it change over time? | Line. Bars when there are few periods, or when each is a total (sales in a month) |
| Which is bigger? | Bars, sorted by size unless the order has a meaning. Long names: bars that lie down, or a table |
| How is a whole made up? | One bar split in parts, or sorted bars of the shares. A pie only for two to four parts that differ clearly |
| How are values spread? | Histogram, or a box for each group |
| Do two things go together? | Points |
| Is it on target? | The figure with its target beside it, or a line with the target drawn |
| Two measures in different units | Two charts, one under the other, on the same time axis. Never two scales in one chart |

More than about five lines or colours is unreadable. Show the few that matter and put the rest together as "Other", or draw one small chart for each on the same scale.

## 3. Prepare the numbers

- Look at them first: gaps, duplicates, a unit that changes, a total among the rows, a last period that is not over yet. Leave out an unfinished period or say that it is one.
- A gap in the data is a gap in the line, not a zero.
- Compare like with like: the same length of time, per head or per visit where sizes differ, and a percentage only together with what it is a percentage of.
- Work figures out with a command or a script, never in your head, and keep the source and the time it was read.
- Never make a number up, not even as an example that looks real. Say where data is missing.

## 4. Draw it

- Bars start at zero. A line need not, but then say so when the change looks large.
- Put a name next to its line or bar rather than in a legend, where the tool can do it. Write units once, in the title or the axis.
- Few, faint grid lines; no frame, no shadow, no 3D, no effects that carry no information.
- Colour says something or is left out. One series: one colour. To point at one: that one in colour, the others grey. Categories: colours that differ in lightness too, in the same order everywhere. An amount: one hue from light to dark. Above and below a middle: two hues that meet in a neutral one.
- Never by colour alone: about one man in twelve cannot tell red from green. Add a label, a sign or a dash.
- Text and lines must be seen on a light and a dark ground.
- Round to what matters (1.2 million, not 1,203,441) and give exact values on hover or in a table beside it. Dates as the reader writes them.

## 5. Where it goes

**A reply or a Clapboard.** Use Claritee's `Chart` (line, bar, area, pie, radar); it has the app's colours, both themes and a hover of its own, so set none of that. `y=a+b` draws two series. It takes at most 500 rows: group them first. Put the title in `title=`.

```claritee
weeks = [{ week: "1 Dec", signups: 41 }, { week: "8 Dec", signups: 44 }, { week: "15 Dec", signups: 92 }];
Chart bar data=[weeks] x=week y=signups title="Sign-ups doubled in the week of the launch"
```

A dashboard is a Clapboard: read the `clapboards` skill. Three to five figures first, each with what it is compared with, then the one chart that explains them, then the table. Not a wall of charts of the same weight.

**A project's own code.** Use the chart library and colours it already has. Only when it has none, propose one. Give the chart a text that says what it shows, for those who cannot see it, and states for loading, no data and an error.

**A picture** (for an email, a document, a pull request). Draw it at twice the size it is shown at, with text that is readable there, and a plain background.

## 6. Check it

Look at the result, in a screenshot where there is one: does the title's claim show within a few seconds, is any label cut off or on top of another, is it right at phone width and in the dark theme? Then check three drawn values against the source. Say what the data covers and what it leaves out.
