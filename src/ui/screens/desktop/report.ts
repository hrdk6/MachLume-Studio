/**
 * Exports what is on screen as one self-contained HTML file: the rendered panels (charts are inline
 * SVG already) with the app's stylesheet copied in, so the report opens in any browser, offline.
 * The native side writes it under Downloads\MachLume Studio (report_save).
 */
import { native } from "../../../desktop/native";

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The app's own CSS rules, as text. */
function appCss(): string {
  return [...document.styleSheets]
    .map((sheet) => {
      try {
        return [...sheet.cssRules].map((r) => r.cssText).join("\n");
      } catch {
        return ""; // a stylesheet from another origin cannot be read; the app has none
      }
    })
    .join("\n");
}

export function reportHtml(root: HTMLElement, title: string, subtitle: string): string {
  const clone = root.cloneNode(true) as HTMLElement;
  // Controls do nothing in a saved page, and a particle canvas would save blank.
  for (const el of clone.querySelectorAll("button, select, input, .no-export, .particles")) el.remove();
  for (const d of clone.querySelectorAll("details")) d.setAttribute("open", "");
  const theme = document.documentElement.getAttribute("data-theme");
  return `<!doctype html>
<html lang="en"${theme ? ` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${appCss()}
.report{max-width:1100px;margin:0 auto;padding:28px 20px 48px}.report-head{margin-bottom:18px}.report-head p{color:var(--ink-2)}</style>
</head>
<body>
<main class="report">
<header class="report-head page-head"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(subtitle)}</p></header>
${clone.innerHTML}
<p class="small faint">Exported from MachLume Studio Desktop on ${escapeHtml(new Date().toLocaleString())}. Everything in this report was measured or computed on this PC.</p>
</main>
</body>
</html>`;
}

/** Saves the report and returns the path the native side wrote. */
export function saveReport(root: HTMLElement, title: string, subtitle: string): Promise<string> {
  return native.reportSave(title, reportHtml(root, title, subtitle));
}
