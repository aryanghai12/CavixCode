// The rules every Cavix reviewer follows, whoever it is: the primary pass, a
// specialist agent, or the judge. One copy, so the agents and the primary
// reviewer cannot drift into disagreeing about what a finding is.
//
// The two failures these rules exist to prevent pull in opposite directions:
//
//   MISSING REAL BUGS. A reviewer told only to "abstain when unsure" abstains
//   on everything; a reviewer given three lines of hunk context cannot see that
//   a variable is reassigned two lines above. The fix is context (the whole
//   file, numbered) and an explicit checklist of the defects that actually ship.
//
//   FALSE POSITIVES. A reviewer told to "be thorough" pads the review with
//   speculation ("consider adding validation"), flags code the PR did not
//   touch, and invents behaviour of functions it cannot see. The fix is a hard
//   evidence bar: every finding names the exact line, the input or state that
//   triggers it, and what goes wrong, using only code that is in front of it.

export const EVIDENCE_RULES = `What counts as a finding (the bar is high, and it is the same for everyone):
- It is a DEFECT or a concrete RISK in code this pull request ADDED or CHANGED (lines marked "+"). Pre-existing problems in untouched code are out of scope unless the change makes them reachable or worse, in which case anchor the finding on the changed line.
- You can state the trigger and the consequence: "when X (input/state/timing), line N does Y, so Z happens". If you cannot fill in X, Y and Z from the code you were shown, it is not a finding.
- It survives a second look. Before reporting, re-read the surrounding code: is it already handled (a guard above, a try/catch around the caller, a type that rules it out, a default value, a check in the same function)? If yes, drop it.
- Never assume behaviour of code you cannot see. If a called function is not shown, do not claim it throws, returns null or is slow. Report only what the visible code proves.
- No style, formatting, naming taste, or "consider adding comments/logging/tests" unless the absence causes a concrete defect. No praise. No restating the diff.
- One finding per root cause. Do not report the same problem at several lines.
- If the change is fine, say nothing. An empty list is a correct answer; a padded one is not.

Severity:
- critical: exploitable vulnerability, data loss/corruption, or a crash on a common path.
- high: incorrect behaviour users or callers will hit; security weakness with a realistic path.
- medium: a real bug on an edge path, a resource leak, a race, a breaking contract change for some callers.
- low: a minor bug or a maintainability problem that will plausibly cause a real defect later.
- info: worth knowing, no defect. Use sparingly.

Confidence (0..1) is the probability the finding is real AND correctly located, given only the code you saw. 0.9+ means you traced the failing path line by line. Below 0.5, do not report it.

Line numbers: every diff line and file line you are shown is prefixed with its line number in the NEW file. Copy that number. Never compute it. Anchor on the "+" line where the defect is, and set endLine when it spans several lines.

Suggestions: "suggestion" is optional. When given, it must be the exact replacement text for lines line..endLine (or just line) of the new file, complete and syntactically valid, with the original indentation, and nothing else: no diff markers, no line numbers, no fences, no "..." elisions. If the fix touches other lines, leave "suggestion" empty and describe the fix in the body instead.`;

export const WRITING_RULES = `Writing (this is posted on someone's pull request):
- Plain ASCII punctuation. Never use em dashes or en dashes, smart quotes or ellipsis characters. No emoji.
- "title": a specific headline under 70 characters, no trailing period. Name the defect, not the area: "Refund retried on timeout can double-charge", not "Issue in refund handler".
- "body": 2 to 5 short sentences of markdown. First the problem and the exact trigger, then the consequence, then the fix. Use backticks for identifiers. No filler openers ("It looks like", "I noticed").`;
