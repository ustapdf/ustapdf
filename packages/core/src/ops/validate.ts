/**
 * Formal PDF validation (veraPDF). The validator itself runs where Java can run
 * (the MCP server, the desktop app); this module defines the contract and parses veraPDF's JSON report.
 */

export type ValidationProfile =
  | 'auto' | '1a' | '1b' | '2a' | '2b' | '2u' | '3a' | '3b' | '3u' | '4' | '4f' | '4e' | 'ua1' | 'ua2';

export const VALIDATION_PROFILES: ValidationProfile[] = ['auto', '1a', '1b', '2a', '2b', '2u', '3a', '3b', '3u', '4', '4f', '4e', 'ua1', 'ua2'];

export interface ValidationRule {
  specification: string;
  clause: string;
  testNumber: number;
  description: string;
  failedChecks: number;
  /** a few failing objects, e.g. "root/document[0]/pages[0]/…" */
  contexts: string[];
  /** veraPDF's error message for the first failing object */
  message?: string;
  tags?: string[];
}

export interface ValidationReport {
  validator: string;
  profile: string;
  compliant: boolean;
  statement?: string;
  passedRules: number;
  failedRules: number;
  passedChecks: number;
  failedChecks: number;
  rules: ValidationRule[];
}

export interface PdfValidator {
  /** true when the validator is installed (does not download anything) */
  available(): Promise<boolean>;
  /** validate; may install the validator on first use (the host decides) */
  validate(bytes: Uint8Array, profile: ValidationProfile): Promise<ValidationReport>;
}

/** Parse the output of `verapdf --format json`. */
export function parseVeraPdfReport(json: string | object): ValidationReport {
  const d: any = typeof json === 'string' ? JSON.parse(json) : json;
  const rep = d.report ?? d;
  const version = (rep.buildInformation?.releaseDetails ?? []).find((r: any) => r.id === 'core' || r.id === 'apps')?.version;
  const job = rep.jobs?.[0];
  if (!job) throw new Error('veraPDF returned no result');
  const sum = rep.batchSummary ?? {};
  if (sum.failedEncryptedJobs) throw new Error('the document is encrypted: veraPDF cannot validate it (and PDF/A does not allow encryption)');
  if (sum.failedParsingJobs) throw new Error('veraPDF could not parse the document');
  const vr = Array.isArray(job.validationResult) ? job.validationResult[0] : job.validationResult;
  if (!vr) {
    const ex = job.taskException ?? job.taskResult?.[0]?.exceptionMessage ?? job.processingError;
    throw new Error(`veraPDF could not validate the document${ex ? `: ${typeof ex === 'string' ? ex : JSON.stringify(ex).slice(0, 300)}` : ''}`);
  }
  const det = vr.details ?? {};
  const rules: ValidationRule[] = (det.ruleSummaries ?? []).filter((r: any) => (r.ruleStatus ?? r.status) !== 'PASSED' && r.status !== 'passed').map((r: any) => ({
    specification: r.specification,
    clause: String(r.clause),
    testNumber: Number(r.testNumber),
    description: r.description,
    failedChecks: Number(r.failedChecks ?? 0),
    contexts: (r.checks ?? []).filter((c: any) => c.status !== 'passed').map((c: any) => String(c.context)).slice(0, 5),
    message: (r.checks ?? []).find((c: any) => c.errorMessage)?.errorMessage,
    tags: r.tags,
  }));
  return {
    validator: `veraPDF${version ? ` ${version}` : ''}`,
    profile: vr.profileName ?? '',
    compliant: !!vr.compliant,
    statement: vr.statement,
    passedRules: Number(det.passedRules ?? 0),
    failedRules: Number(det.failedRules ?? rules.length),
    passedChecks: Number(det.passedChecks ?? 0),
    failedChecks: Number(det.failedChecks ?? 0),
    rules,
  };
}

/** Readable summary of a report (for tool results). */
export function formatReport(r: ValidationReport, maxRules = 25): string {
  const head = `${r.profile || 'validation'} — ${r.validator}: ${r.compliant ? '✓ COMPLIANT' : `✗ NOT compliant — ${r.failedRules} rule(s) failed, ${r.failedChecks} check(s)`} (${r.passedRules} rules passed)`;
  const lines = r.rules.slice(0, maxRules).map((x) => `✗ ${x.specification} §${x.clause}-${x.testNumber}: ${x.description}${x.failedChecks > 1 ? ` (${x.failedChecks}×)` : ''}${x.message && x.message !== x.description ? `\n    ${x.message.slice(0, 220)}` : ''}${x.contexts[0] ? `\n    at ${x.contexts[0].slice(0, 160)}` : ''}`);
  if (r.rules.length > maxRules) lines.push(`… ${r.rules.length - maxRules} more rule(s)`);
  return [head, ...lines].join('\n');
}
