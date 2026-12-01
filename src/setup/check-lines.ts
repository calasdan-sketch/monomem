// The closing check of `monomem setup`: one count line plus what needs a look, or every line with --verbose.
export function closingCheckLines(output: string, verbose: boolean | undefined): string[] {
  const lines = output.split("\n").filter((l) => l.trim());
  if (verbose) return lines.map((l) => "  " + l);
  const out = [`  ${lines.filter((l) => /^\s*\[ok\]/.test(l)).length} checks passed.`];
  for (const l of lines) if (/^\s*\[(warn|fail)\]/.test(l) || /^\s*Verdict:/.test(l)) out.push("  " + l);
  out.push("  Every line of the check: monomem setup --verbose, or monomem check --setup.");
  return out;
}
