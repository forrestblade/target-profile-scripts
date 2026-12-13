// Prints the Vitest json-summary totals as a Markdown table for the job summary.
import { readFileSync } from "node:fs";

const { total } = JSON.parse(readFileSync("coverage/coverage-summary.json", "utf8"));
const rows = ["statements", "branches", "functions", "lines"].map(
  (k) => `| ${k} | ${total[k].pct}% | ${total[k].covered}/${total[k].total} |`,
);
console.log(["## Coverage", "", "| Metric | % | Covered |", "|---|---|---|", ...rows].join("\n"));
