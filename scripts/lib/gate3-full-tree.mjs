import { xp, XP_GATE_SLOW_OP_TIMEOUT_MS } from './proc.mjs';
import { verdictOf } from './verdict.mjs';

/**
 * The whole-tree complexity verdict, answered by xp-gate instead of by us.
 *
 * WHY THIS MODULE EXISTS (and what it replaced)
 * ---------------------------------------------
 * `scripts/hp-gate.mjs` ran lizard over every `.mjs`/`.cjs` in this repository
 * at the CCN 5 threshold -- a second implementation of Gate 3, with its own CSV
 * parser (`lib/ccn.mjs`) and its own extension list, maintained because xp-gate
 * 0.41.91 and earlier could not see `.mjs` at all (upstream #732).
 *
 * #732 was fixed in 0.41.108: `gates/common.ts` now lists `mjs|cjs|mts|cts`
 * first, so `xp-gate check --all` measures this repository's own sources. The
 * duplicate lizard runner was therefore deleted rather than kept as a "second
 * opinion" -- the same measurement by the same tool is not a second opinion.
 *
 * WHAT IS ASKED HERE
 * ------------------
 * One question, in two parts:
 *
 *   1. did Gate 3 actually MEASURE the tree (not `SKIPPED` for lack of files)?
 *   2. was anything over the threshold?
 *
 * Part 1 is the one that cannot be dropped. `check --all` is report-only: it
 * exits 0 whatever the gates said (see xp-gate's `checkAllGates`), and a Gate 3
 * that found no gradable file prints `SKIPPED`, which reads like a pass. So the
 * verdict is read from the transcript, never from the exit code -- the same
 * fail-closed rule `hp-gate.mjs` applied to a lizard run that returned zero
 * functions.
 *
 * WHY `check --all` AND NOT A SINGLE-GATE COMMAND
 * -----------------------------------------------
 * Gate 3's population is `GATE_SCOPE`, and the CLI only ever sets it to `all`
 * from `--all`: `xp-gate check --gates 3` runs Gate 3 in `diff` scope (empty on
 * a clean tree), `xp-gate gate-3 --all` parses `--all` as a PATH. There is no
 * "one gate, whole tree" switch, so the whole report is read and only the Gate 3
 * section is judged. That costs the other gates' runtime, which is the price of
 * asking the tool that owns the answer.
 */

/** The heading line xp-gate prints above a gate's own output. */
const HEADING = 'Gate 3: Cyclomatic Complexity';

/** A heading that ENDS the section, e.g. `━━━ Gate 4: Clean Code + SOLID ━━━`. */
const NEXT_HEADING = /^\s*━+\s*Gate \d+/;

/**
 * A line that ends it too: the run's own tally.
 *
 * `[xp-gate check --all] 10 passed / …` is the ONLY text after the last gate,
 * and it contains the word "passed". Letting it into the section would let a
 * Gate 3 that printed no verdict at all read as a pass -- the silent pass, one
 * line further down. Stopping at the tally keeps the section purely Gate 3's.
 */
const TALLY = /^\s*\[xp-gate check/;

/** A line that ENDS the section: the next gate's heading, or the run's tally. */
function endsSection(line) {
  return NEXT_HEADING.test(line) || TALLY.test(line);
}

/**
 * `check --all` reports everything and exits 0; it can take tens of seconds on
 * a large tree, and its transcript is far larger than a gate's own output.
 */
const TRANSCRIPT_TIMEOUT_MS = XP_GATE_SLOW_OP_TIMEOUT_MS;
const TRANSCRIPT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/** How much of each end of a blocking section is worth keeping. */
const SECTION_EDGE_CHARS = 2000;

/** Colour codes, so a marker match never depends on whether the CLI painted it. */
export function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * The section bounded for a human or a JSON document, with the gap stated.
 *
 * When Gate 3 blocks, its messages carry the WHOLE lizard CSV -- measured 313 KB
 * on this repository (2026-12-17), against 19 KB for a passing run. Printing
 * that buries the one line that matters, so both ends are kept: the head is the
 * gate's own narration, the tail is where the verdict lives. Cutting only the
 * tail would drop `❌ BLOCKED`, which is the opposite of what a reader needs.
 *
 * The gap says exactly how much was dropped, because an unlabelled truncation
 * is the "a count that is too low and looks exact" shape this repository keeps
 * finding. `gate3Verdict` judges the UNBOUNDED section -- the verdict must not
 * depend on how much was printed.
 */
export function printableSection(section) {
  const text = String(section || '');
  if (text.length <= SECTION_EDGE_CHARS * 2) return text;
  const head = text.slice(0, SECTION_EDGE_CHARS);
  const tail = text.slice(-SECTION_EDGE_CHARS);
  const dropped = text.length - head.length - tail.length;
  return `${head}\n…（中间省略 ${dropped} 字符：Gate 3 在 BLOCK 时会把整份 lizard CSV 放进消息）…\n${tail}`;
}

/**
 * Gate 3's own block out of a full `check --all` transcript, or `''`.
 *
 * Split on lines rather than on byte offsets: the headings are box-drawing
 * characters, and matching them by index would break the moment xp-gate
 * re-wraps a line. The section STARTS after the heading, because that heading
 * line matches `NEXT_HEADING` itself -- including it in the body would end the
 * section on its own first line. An empty result means "Gate 3 did not report
 * at all", which is a fact about the run, not a clean tree.
 */
export function gate3Section(transcript) {
  const lines = stripAnsi(transcript).split('\n');
  const start = lines.findIndex((line) => line.includes(HEADING));
  if (start < 0) return '';
  const body = lines.slice(start + 1);
  const stop = body.findIndex((line) => endsSection(line));
  return [lines[start], ...body.slice(0, stop < 0 ? body.length : stop)].join('\n');
}

/**
 * The verdict, and whether anything was measured at all.
 *
 * `measured` is true only for `passed`/`blocked`: both mean lizard ran over a
 * non-empty population. `skipped` (no gradable file) and `unknown` (no readable
 * output) are NOT measurements, and reporting them as a clean full-tree scan is
 * the silent pass this module exists to prevent.
 *
 * @returns {{status: string, measured: boolean, detail: string}}
 */
export function gate3Verdict(transcript) {
  const section = gate3Section(transcript);
  if (!section) {
    return {
      status: 'unknown',
      measured: false,
      detail: 'xp-gate 的报告里没有 Gate 3 的输出 —— 这一轮没有得到复杂度结论',
    };
  }
  const status = verdictOf(section);
  const measured = status === 'passed' || status === 'blocked';
  return { status, measured, detail: detailFor(status) };
}

/** One sentence per verdict, naming what the reader should do next. */
function detailFor(status) {
  if (status === 'blocked') return 'Gate 3 在全树里发现了超过 CCN 5 的函数';
  if (status === 'passed') return 'Gate 3 扫描了全树，所有函数都在 CCN 5 以内';
  if (status === 'skipped') {
    return 'Gate 3 报 SKIPPED —— 它一个可量的源文件都没找到，这不是「干净」';
  }
  return 'Gate 3 的输出无法解析 —— 按未测量处理，不要读成通过';
}

/**
 * Run `xp-gate check --all` and answer for Gate 3 alone.
 *
 * `deps.xp` is the seam tests inject so no test spawns the real CLI; the default
 * is `xp()` from `lib/proc.mjs`, which resolves the installed package and handles
 * the Windows `.cmd` launcher the same way every other caller does.
 *
 * @returns {{status: string, measured: boolean, detail: string, transcript: string}}
 */
export function readWholeTree(deps = {}) {
  const run = spawnCheck(deps.xp || xp);
  if (run.why) {
    return { status: 'unknown', measured: false, detail: run.why, transcript: run.transcript };
  }
  return { ...gate3Verdict(run.transcript), transcript: run.transcript };
}

/**
 * Spawn `xp-gate check --all` and normalise the outcome to two facts: what the
 * CLI wrote, and why there is no verdict (or `''` when there is one).
 *
 * A spawn failure and a timeout both mean "no verdict was reached"; both are
 * reported as such rather than falling through to the transcript, which would
 * then be read as an empty (and therefore clean) section. `try` covers the call
 * itself; `unfinishedWhy` covers a process that started and did not finish.
 */
function spawnCheck(runXp) {
  try {
    const result = runXp(['check', '--all'], {
      timeout: TRANSCRIPT_TIMEOUT_MS,
      encoding: 'utf8',
      maxBuffer: TRANSCRIPT_MAX_BUFFER_BYTES,
    });
    return { transcript: transcriptOf(result), why: unfinishedWhy(result) };
  } catch (error) {
    return { transcript: '', why: `xp-gate check --all 无法启动：${error.message}` };
  }
}

/** Everything the CLI wrote, as one string. */
function transcriptOf(result) {
  return `${result.stdout || ''}${result.stderr || ''}`;
}

/** Why a run that STARTED still produced no verdict, or `''` when it did. */
function unfinishedWhy(result) {
  if (result.error) return `xp-gate check --all 没有完成：${result.error.message}`;
  if (result.status === null || result.status === undefined) {
    return 'xp-gate check --all 没有完成：进程被终止（超时或信号）';
  }
  return '';
}

/**
 * The JSON-shaped report both `scripts/full-tree.mjs` and `audit` print.
 *
 * One function decides what "ok" means, so the exit code of the standalone
 * script and the verdict of the audit's third layer cannot drift apart: both
 * are the same two conditions -- Gate 3 measured the tree, and it found nothing
 * over the threshold. The section travels with the verdict because a verdict
 * nobody can check is a verdict nobody should trust.
 *
 * @returns {{ok: boolean, status: string, measured: boolean, detail: string, section: string}}
 */
export function wholeTreeReport(deps = {}) {
  const tree = readWholeTree(deps);
  return {
    ok: tree.measured && tree.status === 'passed',
    status: tree.status,
    measured: tree.measured,
    detail: tree.detail,
    section: printableSection(gate3Section(tree.transcript)),
  };
}
