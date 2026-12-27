/*
 * "Report a problem": a text the user sees, may change and sends themself, by e-mail or as a public GitHub issue.
 * UstaPDF sends nothing. The text never holds the document, its name or words from it: what a message quotes is
 * left out, as are names of files, folders, addresses and long numbers.
 */
import { systemName, withoutPrivate } from './report-text';
import { APP_VERSION } from './version-info';
import { t } from './i18n';
import { h, modal, toast } from './ui';

export const REPORT_MAIL = 'ustapdf@gmail.com';
const ISSUES = 'https://github.com/ustapdf/ustapdf/issues/new';

export interface Problem { tool?: string; message?: string; names?: string[] }

export function reportText(p: Problem, ua = navigator.userAgent): string {
  return [t.repWhat, '', '', t.repExpected, '', '', '—',
    `UstaPDF ${APP_VERSION} · ${systemName(ua)}`,
    ...(p.tool ? [`${t.repTool}: ${p.tool}`] : []),
    ...(p.message ? [`${t.repMessage}: ${withoutPrivate(p.message, p.names)}`] : [])].join('\n');
}

const subject = (p: Problem) => `UstaPDF ${APP_VERSION}: ${t.repTitle}${p.tool ? ` (${p.tool})` : ''}`;
/** A link can hold only so much; the rest is cut, not lost without a word. */
const fit = (s: string) => (encodeURIComponent(s).length > 6000 ? `${s.slice(0, 1200)}\n…` : s);
export const mailLink = (p: Problem, body: string) => `mailto:${REPORT_MAIL}?subject=${encodeURIComponent(subject(p))}&body=${encodeURIComponent(fit(body).replace(/\n/g, '\r\n'))}`;
export const issueLink = (p: Problem, body: string) => `${ISSUES}?title=${encodeURIComponent(subject(p))}&body=${encodeURIComponent(fit(body))}`;

export function reportProblem(p: Problem = {}) {
  const ta = h('textarea', { rows: 12, spellcheck: true, 'aria-label': t.repTitle, style: { width: 'min(560px, 84vw)', resize: 'vertical' } }) as HTMLTextAreaElement;
  ta.value = reportText(p);
  const body = h('div', { class: 'reportbox' }, h('p', {}, t.repIntro), ta, h('p', { class: 'muted' }, t.repPrivacy.replace('{mail}', REPORT_MAIL)));
  const go = (url: string) => { window.open(url, '_blank', 'noopener'); return false; };
  void modal(t.repTitle, body, [
    { label: t.close },
    { label: t.repCopy, onClick: () => { void navigator.clipboard.writeText(`${REPORT_MAIL}\n\n${ta.value}`).then(() => toast(t.repCopied), () => toast(t.convCopyFailed, true)); return false; } },
    { label: t.repGithub, onClick: () => go(issueLink(p, ta.value)) },
    { label: t.repMail, primary: true, onClick: () => go(mailLink(p, ta.value)) },
  ]);
  setTimeout(() => { ta.focus(); ta.setSelectionRange(t.repWhat.length + 1, t.repWhat.length + 1); });
}
