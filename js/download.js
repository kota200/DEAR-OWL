import {
  downloadBlob,
  objectsToCsv,
  sanitizeFileName
} from "./utils.js";
import {
  RESULT_COLUMN_LABELS,
  RESULT_COLUMNS
} from "./config.js";

function timestamp() {
  return new Date()
    .toISOString()
    .replace(/[:.]/g, "")
    .replace("T", "_")
    .slice(0, 15);
}

function baseName(context) {
  const dataset = context.dataset?.species || context.dataset?.id || "uploaded";
  const reference = context.dataset?.reference || "matrix";
  const control = context.controlSamples.map((sample) => sample.sample_id).slice(0, 3).join("_");
  const treatment = context.treatmentSamples.map((sample) => sample.sample_id).slice(0, 3).join("_");
  return sanitizeFileName(`${dataset}_${reference}_${control}_vs_${treatment}_${timestamp()}`);
}

function downloadText(text, filename, type) {
  downloadBlob(new Blob([text], { type }), filename);
}

function resultColumns(rows) {
  const columns = [...RESULT_COLUMNS];

  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (key.startsWith("TPM:") && !columns.includes(key)) {
        columns.push(key);
      }
    }
  }

  return columns.filter((column) =>
    rows.some((row) => Object.prototype.hasOwnProperty.call(row, column))
  );
}

function resultCsv(rows, bom) {
  if (!rows.length) {
    return objectsToCsv([{ message: "No rows" }], ["message"], { bom });
  }

  const columns = resultColumns(rows);
  const displayColumns = columns.map((column) => RESULT_COLUMN_LABELS[column] || column);
  const displayRows = rows.map((row) => Object.fromEntries(
    columns.map((column, index) => [displayColumns[index], row[column]])
  ));
  return objectsToCsv(displayRows, displayColumns, { bom });
}

function rawCsv(text, bom) {
  const body = text || "message\r\nNo normalized-count data\r\n";
  return bom && !body.startsWith("\uFEFF") ? `\uFEFF${body}` : body;
}

function getSampleId(sample) {
  return sample.sample_id || sample.SRA || sample.sample || sample.id;
}

function buildTwoGroupDeseq2RScript(context, parameters) {
  const nl = String.fromCharCode(10);
  const controlIds = (context.controlSamples || []).map((s) => JSON.stringify(getSampleId(s))).join(", ");
  const treatmentIds = (context.treatmentSamples || []).map((s) => JSON.stringify(getSampleId(s))).join(", ");
  const prefilterBlock = parameters.preFiltering
  ? "keep <- rowSums(countMatrix) >= " + Number(parameters.minimumCount) + nl + "countMatrix <- countMatrix[keep, , drop = FALSE]"
  : "# Low-expression pre-filtering disabled";
  const testLine = parameters.test === "LRT"
  ? "dds <- DESeq2::nbinomLRT(dds, reduced = ~ 1)"
  : "dds <- DESeq2::nbinomWaldTest(dds)";
  const indFilt = parameters.independentFiltering ? "TRUE" : "FALSE";
  const cooks = parameters.cooksCutoff ? "TRUE" : "FALSE";
  return [
    "# Reproducible DESeq2 R script exported from DEAR-OWL (" + (context.appVersion || "") + ")",
    "library(DESeq2)",
    "",
    "# 1. Load raw integer count matrix (first column = Gene ID)",
    'countsDf <- read.csv("your_counts.csv", row.names = 1, check.names = FALSE)',
    "",
    "controlSamples <- c(" + controlIds + ")",
    "treatmentSamples <- c(" + treatmentIds + ")",
    "selectedSamples <- c(controlSamples, treatmentSamples)",
    "countMatrix <- as.matrix(countsDf[, selectedSamples, drop = FALSE])",
    'storage.mode(countMatrix) <- "integer"',
    "",
    "colData <- data.frame(",
    " group = factor(",
    ' c(rep("control", length(controlSamples)), rep("treatment", length(treatmentSamples))),',
    ' levels = c("control", "treatment")',
    " ),",
    " row.names = selectedSamples",
    ")",
    "",
    "# 2. Low-expression pre-filtering",
    prefilterBlock,
    "",
    "# 3. Run DESeq2",
    "dds <- DESeq2::DESeqDataSetFromMatrix(countData = countMatrix, colData = colData, design = ~ group)",
    "dds <- DESeq2::estimateSizeFactors(dds, type = " + JSON.stringify(parameters.sfType || "ratio") + ")",
    "dds <- DESeq2::estimateDispersions(dds, fitType = " + JSON.stringify(parameters.fitType || "parametric") + ")",
    testLine,
    "",
    'res <- DESeq2::results(dds, contrast = c("group", "treatment", "control"), alpha = ' + Number(parameters.fdrThreshold) + ", independentFiltering = " + indFilt + ", cooksCutoff = " + cooks + ")",
    'write.csv(as.data.frame(res), file = "deseq2_results.csv", row.names = TRUE)',
    ""
  ].join(nl);
}

export function renderDownloads({
  container,
  rows,
  normalizedCsv,
  context,
  parameters,
  summary,
  analysisLog,
  runtimeSummary
}) {
  container.replaceChildren();

  const bomLabel = document.createElement("label");
  bomLabel.className = "inline-check";
  const bomCheckbox = document.createElement("input");
  bomCheckbox.type = "checkbox";
  bomCheckbox.checked = true;
  bomLabel.append(bomCheckbox, document.createTextNode(" Add UTF-8 BOM for Excel"));

  const grid = document.createElement("div");
  grid.className = "download-grid";

  function addButton(label, getText, extension, type = "text/csv;charset=utf-8") {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => {
      const name = `${baseName(context)}_${sanitizeFileName(label.toLowerCase())}.${extension}`;
      downloadText(getText(Boolean(bomCheckbox.checked)), name, type);
    });
    grid.append(button);
  }

  addButton("All genes", (bom) => resultCsv(rows, bom), "csv");
  addButton("Upregulated genes", (bom) => resultCsv(rows.filter((row) => row.direction === "Up"), bom), "csv");
  addButton("Downregulated genes", (bom) => resultCsv(rows.filter((row) => row.direction === "Down"), bom), "csv");
  addButton("Significant genes", (bom) => resultCsv(rows.filter((row) => row.direction === "Up" || row.direction === "Down"), bom), "csv");
  addButton("Normalized counts", (bom) => rawCsv(normalizedCsv, bom), "csv");
  addButton("Selected samples", (bom) => {
    const samples = [
      ...context.controlSamples.map((sample) => ({ ...sample, group: "control" })),
      ...context.treatmentSamples.map((sample) => ({ ...sample, group: "treatment" }))
    ];
    const columns = samples.length ? Object.keys(samples[0]) : ["sample_id", "group"];
    return objectsToCsv(samples, columns, { bom });
  }, "csv");

  addButton("Analysis parameters", () => JSON.stringify({
    appVersion: context.appVersion,
    webrVersion: runtimeSummary.webrVersion,
    rVersion: summary.rVersion || runtimeSummary.rVersion,
    deseq2Version: summary.deseq2Version || runtimeSummary.deseq2Version,
    dataset: context.dataset?.id || "uploaded",
    controlSamples: context.controlSamples.map((sample) => sample.sample_id),
    treatmentSamples: context.treatmentSamples.map((sample) => sample.sample_id),
    parameters,
    timestamp: new Date().toISOString()
  }, null, 2), "json", "application/json;charset=utf-8");

  addButton("Analysis summary", () => Object.entries(summary)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n") + "\n", "txt", "text/plain;charset=utf-8");

  addButton("Analysis log", () => analysisLog || "No analysis log was captured.\n", "txt", "text/plain;charset=utf-8");

  const isDeseq2 = context.engine === "deseq2" || (context.engine !== "ztest" && runtimeSummary?.channelType !== "Native JavaScript Z-test");
  if (isDeseq2) {
    addButton("DESeq2 R script (.R)", () => buildTwoGroupDeseq2RScript(context, parameters), "R", "text/plain;charset=utf-8");
  }
  container.append(bomLabel, grid);
  const enrichHeading = document.createElement("h4");
  enrichHeading.textContent = "Export DEG list for enrichment analysis";
  const enrichControls = document.createElement("div");
  enrichControls.className = "venn-controls";
  const subsetSelect = document.createElement("select");
  for (const [val, lbl] of [
    ["sig", "All DEGs (Up + Down)"],
    ["Up", "Upregulated only"],
    ["Down", "Downregulated only"]
  ]) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = lbl;
    subsetSelect.append(opt);
  }
  const statusMsg = document.createElement("span");
  statusMsg.className = "muted";
  const getGenes = () => {
    const mode = subsetSelect.value;
    return rows
    .filter((r) => (mode === "sig" ? r.direction === "Up" || r.direction === "Down" : r.direction === mode))
    .map((r) => r.gene_id)
    .filter(Boolean);
  };
  enrichControls.append(subsetSelect);
  const toolGrid = document.createElement("div");
  toolGrid.className = "download-grid";
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "Copy DEG IDs";
  copyBtn.addEventListener("click", async () => {
    const genes = getGenes();
    if (!genes.length) {
      statusMsg.textContent = "No DEGs found for this selection.";
      return;
    }
    try {
      await navigator.clipboard.writeText(genes.join(String.fromCharCode(10)));
      statusMsg.textContent = "Copied " + genes.length.toLocaleString() + " gene IDs to clipboard.";
    } catch {
      statusMsg.textContent = "Clipboard copy failed. Please check browser permissions.";
    }
  });
  toolGrid.append(copyBtn);
  const externalTools = [
    ["Copy & open g:Profiler", "https://biit.cs.ut.ee/gprofiler/gost"],
    ["Copy & open Enrichr", "https://maayanlab.cloud/Enrichr/"],
    ["Copy & open WebGestalt", "https://www.webgestalt.org/"],
    ["Copy & open STRING", "https://string-db.org/"]
  ];
  for (const [label, url] of externalTools) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.addEventListener("click", async () => {
      const genes = getGenes();
      if (!genes.length) {
        statusMsg.textContent = "No DEGs found for this selection.";
        return;
      }
      try {
        await navigator.clipboard.writeText(genes.join(String.fromCharCode(10)));
        statusMsg.textContent = "Copied " + genes.length.toLocaleString() + " gene IDs. Paste them into the opened tool.";
      } catch {
        statusMsg.textContent = "Opened tool (clipboard copy was blocked by the browser).";
      }
      window.open(url, "_blank", "noopener,noreferrer");
    });
    toolGrid.append(btn);
  }
  container.append(enrichHeading, enrichControls, toolGrid, statusMsg);
}
