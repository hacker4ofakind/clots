"use client";

import { useMemo } from "react";
import { EChartsAreaChart } from "@/components/evilcharts/charts/echarts-area-chart";
import { EChartsBarChart } from "@/components/evilcharts/charts/echarts-bar-chart";
import { EChartsLineChart } from "@/components/evilcharts/charts/echarts-line-chart";
import { EChartsPieChart } from "@/components/evilcharts/charts/echarts-pie-chart";
import { EChartsRadarChart } from "@/components/evilcharts/charts/echarts-radar-chart";
import type { ChartConfig } from "@/components/evilcharts/ui/echarts-chart";

type Row = Record<string, unknown>;

/** A chart of the design's own colours: the five chart tokens, which follow the theme. */
const colour = (i: number) => ({ light: [`var(--chart-${(i % 5) + 1})`], dark: [`var(--chart-${(i % 5) + 1})`] });

/** The most rows a chart draws: a phone does not need more points than it has pixels. */
const MAX_ROWS = 500;

export function ClChart({ variant, data, x, y }: { variant: "line" | "bar" | "area" | "pie" | "radar"; data: Row[]; x: string; y: string[] }) {
  const rows = useMemo(() => data.slice(0, MAX_ROWS).filter((r) => r !== null && typeof r === "object"), [data]);
  const config = useMemo<ChartConfig>(() => {
    if (variant === "pie") return Object.fromEntries(rows.map((r, i) => [String(r[x]), { label: String(r[x]), colors: colour(i) }]));
    return Object.fromEntries(y.map((k, i) => [k, { label: k, colors: colour(i) }]));
  }, [variant, rows, x, y]);
  if (rows.length === 0) return <p className="text-body text-muted-foreground">No data to chart.</p>;
  const numeric = rows.map((r) => ({ ...r, ...Object.fromEntries(y.map((k) => [k, Number(r[k])])) }));
  const className = "h-56 w-full";
  if (variant === "pie") {
    return (
      <EChartsPieChart data={numeric} config={config} dataKey={y[0]} nameKey={x} className={className}>
        <EChartsPieChart.Pie />
        <EChartsPieChart.Tooltip />
        <EChartsPieChart.Legend />
      </EChartsPieChart>
    );
  }
  if (variant === "radar") {
    return (
      <EChartsRadarChart data={numeric} config={config} className={className}>
        {y.map((k) => (
          <EChartsRadarChart.Radar key={k} dataKey={k} />
        ))}
        <EChartsRadarChart.PolarGrid />
        <EChartsRadarChart.PolarAngleAxis dataKey={x} />
        <EChartsRadarChart.Tooltip />
      </EChartsRadarChart>
    );
  }
  if (variant === "bar") {
    return (
      <EChartsBarChart data={numeric} config={config} xDataKey={x} className={className}>
        {y.map((k) => (
          <EChartsBarChart.Bar key={k} dataKey={k} />
        ))}
        <EChartsBarChart.XAxis dataKey={x} />
        <EChartsBarChart.Grid />
        <EChartsBarChart.Tooltip />
        {y.length > 1 ? <EChartsBarChart.Legend /> : null}
      </EChartsBarChart>
    );
  }
  if (variant === "area") {
    return (
      <EChartsAreaChart data={numeric} config={config} xDataKey={x} className={className}>
        {y.map((k) => (
          <EChartsAreaChart.Area key={k} dataKey={k} />
        ))}
        <EChartsAreaChart.XAxis dataKey={x} />
        <EChartsAreaChart.Grid />
        <EChartsAreaChart.Tooltip />
        {y.length > 1 ? <EChartsAreaChart.Legend /> : null}
      </EChartsAreaChart>
    );
  }
  return (
    <EChartsLineChart data={numeric} config={config} xDataKey={x} className={className}>
      {y.map((k) => (
        <EChartsLineChart.Line key={k} dataKey={k} />
      ))}
      <EChartsLineChart.XAxis dataKey={x} />
      <EChartsLineChart.Grid />
      <EChartsLineChart.Tooltip />
      {y.length > 1 ? <EChartsLineChart.Legend /> : null}
    </EChartsLineChart>
  );
}
