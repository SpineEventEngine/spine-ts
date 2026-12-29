# Text review

Use these criteria for any text written for people, including specifications,
proposals, guides, API documentation, review reports and pull request descriptions.
Format-specific rules still apply. The criteria guide the review. They do not
prescribe fourteen sections for the reader.

## Audience and definitions

Before drafting or reviewing, state the audience, reader profile and reading
objective in the assignment. Infer them from the request and intended use
when they are clear. Give independent reviewers the same starting point.

- **Audience** means the people who will use the text, identified by their
  role and the work they are doing.
- **Reader profile** states what those people already know and what the
  author must explain. Distinguish groups if their needs differ.
- **Reading objective** describes what a reader should be able to explain,
  decide or do after reading.
- **Context** is the information the reader needs beyond that starting knowledge
  to understand the subject and its consequences.
- **A self-contained topic** is one question, change, mechanism or decision a
  reader may consult separately. It may span several paragraphs and illustrations.
- **Material information** is anything whose omission could change the reader's
  interpretation, decision or use of the system.
- **Insider knowledge** comes from participation in discussions, implementation
  or earlier reviews. Never assume that the reader shares it.

For example, an application developer evaluating a Spine release knows TypeScript,
Protobuf and Agent handlers. They may have never opened the server source or seen
the design discussion. After reading, they should be able to identify which
handlers change and predict what a failed model call will deliver. An adapter
developer also needs to identify the callbacks their implementation must supply.

## Review criteria

### 1. Audience fit

Match vocabulary, depth and examples to the reader profile. An application
developer may know what an Event is and still need to learn when the server
decodes it. Explain the unfamiliar step without reteaching the familiar one.

### 2. Relevance and coverage

Account for each requested outcome and each material change. Every section
should help the reader reach the objective. A change to model selection calls
for an explanation of the affected choices. A tour of the entire AI API can
obscure that explanation.

### 3. Sufficient context

Introduce the actor, situation and prior behavior before explaining a change.
“Removed a duplicate permission check” leaves out who checked what, when the
first check ran and which protection remains. Supply that information where
readers need it. A link should let them verify an explanation.

During the critic pass, read each question in isolation with links hidden.
For each question, record the input, the current result, the proposed result
and the passage that explains the choice. Flag missing context even when a
test, example application, source link or another section supplies the answer.
A summary of all questions cannot substitute for this check. For other
documents, apply the same check to each independently usable topic.

### 4. Significance and prominence

Rank topics by consequences for readers. A change affecting every caller of
the default clock warrants more prominence than a method rename affecting one
adapter, regardless of how long either change took to implement.

### 5. Scope accuracy

Give the mechanism its full scope and state the actual conditions. If decoding
changes for every type packed in `Any`, name that change in the heading.
Two handlers reading the same Event illustrate one consequence. A heading about
handlers alone would hide the effect on other callers.

### 6. Accuracy and evidence

Check claims against the relevant version, public contract and observed behavior.
Distinguish observations, estimates, proposals and decisions. A test using one
`Any` instance twice establishes nothing about two instances with equal bytes.

### 7. Logical progression

Introduce each prerequisite before relying on it. Show where an application
chooses a model and who uses that choice before discussing authorization.
Make each causal step explicit enough for the reader to predict the result.

### 8. Informative headings

Read the headings by themselves. They should identify the subject, scope and
relationship of the sections. “Query results” gives little guidance. “Entity
queries return all matches unless the caller sets a limit” tells a reader
whether the section affects their application.

### 9. Plain language and domain vocabulary

Use ordinary language and established terms from the domain being described.
**Agent jargon is unacceptable.** Remove shorthand invented during planning,
implementation or review. Name the actor, action and object directly.

A term used by a provider does not automatically become a Spine concept.
Calling the input to a model a “fact” imports vocabulary that Spine does not
define. In the Support example, say that the Agent passes the
`DraftSupportReply` Command as input. When a provider term matters, name the
provider and explain how the term maps to the application.

### 10. Explanations and illustrations

**Explain the behavior in words. Use code where the reader needs to see an API
or data shape. Use diagrams where the reader needs to follow an interaction.**
Long stretches of uninterrupted prose make readers keep too many details in
mind. Place each illustration beside the step it clarifies.

For an API change, show the same input before and after, identify the values
supplied by the application and explain the observable difference. For an
asynchronous call, show who posts the Command, when storage commits and which
Event reaches the handler. Explain the consequence of the ordering.

Check runnable examples against the actual API. Label excerpts and proposed
code. Parse Mermaid diagrams and verify the participants, order and alternatives
against the implementation. Omit illustrations that add no information.

### 11. Reasoning and attribution

Show how the evidence supports the conclusion. For a decision, give its source,
the relevant alternatives and their consequences. “For reliability” alone
cannot justify another check. Identify a supported failure, its effect and how
the check prevents it. Distinguish recommendations from approved decisions.

### 12. Consistency

Compare headings, summary, prose, code, diagrams and conclusions. They should
agree on names, values, conditions and guarantees. “Once per message instance”
and “once per distinct byte sequence” describe different behavior.

### 13. Concision

Remove passages that add no understanding. Keep the steps that explain why
a failure occurs, what changes and how the reader can tell. Repeating the
investigation chronologically rarely helps the reader reproduce its result.

### 14. Visual readability

Inspect the text in its intended format. Check spacing, paragraph length,
heading levels, lists, emphasis and code width. Let prose wrap naturally.
Reserve emphasis for genuine priorities. When comparing code, put **Before**
and **After** immediately above their respective blocks.

## Review method and findings

First check the entire text against the assignment, decisions, implementation
and examples. Then read it again as a critic using only the reader profile.
Read the headings alone, trace the main example and identify any step that
requires insider knowledge. Check whether the illustrations actually resolve it.

For each finding, identify the passage or omission, the criterion, the specific
misunderstanding or difficulty for the reader and a concrete correction.
“Needs more context” alone gives the author no way to fix the passage.

## Evidence required from each reviewer

The orchestrator gives each reviewer the same reading objective, the exact
draft revision and the relevant sources. Identify a draft by its file and
revision or by a snapshot label for text in chat. For changes, identify both
the baseline and the proposed version. Give reviewers no earlier verdicts.

Each reviewer returns a short private review record, even when both passes
find no defects. Identify the draft and report what each pass checked.
After both passes, give **one final verdict per numbered criterion** across
the two passes. Include the criterion number and supporting evidence. A single
verdict for a range of criteria is incomplete. If either pass found a problem,
report it under the affected criterion even when the other pass found none.

- **Pass** — locate a passage and describe the concrete check and its result.
  For accuracy, cite the source or observation used to check the claim.
- **Finding** — locate the problem, explain the consequence for the reader and
  propose a correction. List all material findings. A reference to a finding
  in either pass can supply this evidence.
- **N/A** — explain which feature of the document makes the criterion
  inapplicable. Lack of evidence or time cannot justify this verdict.

For example, “8. Pass — headings checked” gives the author nothing to verify.
A useful finding reads “8. Finding — the history heading presents paired Events
as new. Readers already received start and finish Events for provider calls.
Name the replacement of the separate operation success and failure Events.”

### Evidence for summaries and headings

During the critic pass, read the title, headings and summary in isolation.
Account for each heading and summary point by location. Group locations only
when they make the same claim. A navigational heading such as “Breaking changes”
can simply identify the material it groups.

For each claimed change, show what the reader could do before, what changes
now, the source for the comparison and who sees the difference. Compare a PR
against its target branch at the merge base. For a proposal compare current
behavior with proposed behavior and label each accordingly. For text describing
no change, state the reader's question and where the section answers it.

For example, a comparison of the two versions of `interaction_events.proto`
shows that provider calls already had start and finish Events. The operation
used to end with `AgentAiResultAdmitted` or `AgentAiOperationFailed`. A history
reader now checks the outcome of `AiOperationFinished`. A heading about
“paired Events” misses the change that affects that reader.

Flag a claim when the baseline already had the advertised behavior or the
reader cannot tell what changes for them. Apply the same check to suggested
replacement wording.

## Acceptance of a text review

The orchestrator checks the following before counting a round.

1. Match the draft revision and both passes to the assignment. Compare the
   reported criterion numbers against the full list and the cited locations
   against the draft's headings and summary points. Return missing, duplicate,
   stale or unsupported entries to the reviewer for completion. An overall
   approval cannot fill a gap.
2. Independently compare each summary and heading claim with the sources and
   the reader's objective. Challenge unsupported passes as well as findings.
   If a check cannot be completed, record it as unresolved and keep the round
   open. If the reviewer is unavailable, repeat that round with a fresh reviewer.
3. Record the correction or a specific reason for declining each finding.
   Apply corrections before the next reviewer reads the draft. After the last
   edit, reread the entire text and recheck affected criteria, headings,
   summary points, examples, diagrams and links against the final revision.

Keep the evidence in the temporary review record. Do not commit review
transcripts or append the checklist to the reader's document. Follow the
[review procedure](BUILD_PROTOCOL.md#text-review) for independent rounds.
