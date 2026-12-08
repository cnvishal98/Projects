import { themeQuartz } from "ag-grid-community";

/** AG Grid theme bound to the app's CSS tokens, so light/dark switch with the page. */
export const gridTheme = themeQuartz.withParams({
  fontFamily: "inherit",
  fontSize: 13,
  headerFontSize: 12,
  headerFontWeight: 600,
  backgroundColor: "var(--surface)",
  foregroundColor: "var(--ink)",
  headerTextColor: "var(--muted)",
  headerBackgroundColor: "var(--surface)",
  borderColor: "var(--line)",
  rowBorder: { color: "var(--line)" },
  oddRowBackgroundColor: "var(--surface)",
  rowHoverColor: "var(--surface-2)",
  selectedRowBackgroundColor: "var(--surface-2)",
  accentColor: "var(--focus)",
  wrapperBorder: false,
  wrapperBorderRadius: 0,
  rowHeight: 38,
  headerHeight: 40,
  spacing: 6,
  cellHorizontalPadding: 12,
  columnBorder: false,
  headerColumnBorder: false,
  pinnedRowBorder: { color: "var(--line-strong)", width: 1 },
});
