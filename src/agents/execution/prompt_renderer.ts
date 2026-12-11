import { V_MODEL_TEST_PHASES, type Step } from '../../domain/planning/execution_plan.js';
import { resolveQualityGate } from '../../domain/quality/stage_quality.js';
import { VALIDATION_CONTRACT_DEFECT_CODE } from '../../domain/tickets/ticket.js';
import { getPromptLocale, tFor, type Locale } from '../../i18n/index.js';
import type { ExecutionPromptContext } from '../../application/execution/execution_turn_request.js';

export function renderExecutionUserPrompt(
  input: ExecutionPromptContext,
  toolDocs: string,
  initialMissingOutputs: string[] = [],
  locale: Locale = getPromptLocale(),
): string {
  const work = input.work;
  const compactContext = !!input.debugContext;
  const snippets = input.contextSnippets ?? [];
  const debugRepairSnippetCount = Math.max(
    1,
    snippets.filter((snippet) => isDebugRepairSnippet(snippet.path)).length,
  );
  const debugRepairBudgetChars = Math.floor(
    (input.ctx.contextWindowTokens ?? 128 * 1024) * 3 * 0.3,
  );
  const debugRepairSnippetLimit = Math.max(
    1_800,
    Math.min(6_000, Math.floor(debugRepairBudgetChars / debugRepairSnippetCount)),
  );
  const snippetLimit = compactContext ? 900 : 2200;
  const architectureLimit = compactContext ? 3000 : 8000;
  const failureLogLimit = compactContext ? 2200 : 4000;
  const adaptive = input.runtimeEvidence === 'adaptive-v1';
  const runtimeSnippets = snippets.filter((snippet) => snippet.source === 'runtime');
  const runtimeBlock = runtimeSnippets.length > 0
    ? [
        '## inline runtime evidence',
        'The identifiers below label captured Runtime evidence, not files in the workspace. Use the included content directly; do not read or write these identifiers with file tools. A truncation marker does not imply a readable file exists.',
        ...runtimeSnippets.map((snippet) =>
          `### evidence identifier: ${snippet.path}\n\`\`\`\n${adaptive ? snippet.content : truncate(snippet.content, architectureLimit)}\n\`\`\``),
        '',
      ].join('\n\n')
    : '';
  const contextBlock = snippets.filter((snippet) => snippet.source !== 'runtime')
    .map((snippet) =>
      `### ${snippet.path}\n\`\`\`\n${truncate(
        snippet.content,
        snippet.path === '.xcompiler/architecture-contract.json' ||
          snippet.path.startsWith('.xcompiler/objects/ticket/')
          ? architectureLimit
          : compactContext && isDebugRepairSnippet(snippet.path)
            ? debugRepairSnippetLimit
            : snippetLimit,
      )}\n\`\`\``,
    )
    .join('\n\n');
  const debugRepairPacket = compactContext && snippets.some((snippet) =>
    isDebugRepairSnippet(snippet.path)
  )
    ? [
        '## debug repair packet',
        'The source, test, manifest, and config snippets below were loaded from the current workspace for this attempt.',
        'Use any complete snippet directly for patch/write actions; do not spend another turn rereading it.',
        'Direct local imports of failure-related code are included when available. Reconcile test calls against those implementation exports before editing; a symbol absent from current snippets must not be invented.',
        'Only read a file again when its snippet explicitly ends with a truncation marker and the missing section is required for the repair.',
        '',
      ].join('\n')
    : '';
  const debugBlock = input.debugContext
    ? [
        input.debugContext.bugTicketId ? `## bug ticket\nid: ${input.debugContext.bugTicketId}\n` : '',
        input.debugContext.debugBrief ? `${input.debugContext.debugBrief}\n` : '',
        `## compact failure evidence\n\`\`\`\n${truncate(input.debugContext.failureLog, failureLogLimit)}\n\`\`\`\n`,
        input.debugContext.suggestions ? `\n${input.debugContext.suggestions}\n` : '',
      ].join('\n')
    : '';
  const verificationScope = input.debugContext?.verificationScope
    ? [
        '## inherited paired verification gate',
        `verification step: ${input.debugContext.verificationScope.stepId}`,
        `verification phase: ${input.debugContext.verificationScope.phase}`,
        'exact executable tests:',
        ...input.debugContext.verificationScope.testArgs.map((testPath) => `- ${testPath}`),
        'This Bug was routed back from the paired verification Step. Repair only the root cause exposed by these tests.',
        'Use run_tests without replacing the inherited selectors. Do not widen it to all-project tests owned by later V-model Steps; the CODE delivery gate may separately run its stage-specific compiler/static check.',
        'A defect outside this exact gate belongs to its own owning Step and Ticket; do not absorb it into the current Bug.',
        '',
      ].join('\n')
    : '';
  const deferredVerificationScope = input.debugContext?.deferredVerificationScope
    ? [
        '## paired verification deferred to change-request propagation',
        `verification step: ${input.debugContext.deferredVerificationScope.stepId}`,
        `verification phase: ${input.debugContext.deferredVerificationScope.phase}`,
        'This Bug was routed to an upstream source phase. Repair only the contract, design, and paired test artifacts owned by the current writable scope.',
        'Do not modify downstream product implementation from this phase and do not weaken or replace behavioral tests to make the old implementation pass.',
        'Do not repeatedly run the deferred paired gate after an unchanged downstream implementation has already produced conclusive failure evidence.',
        'If the current upstream repair is complete and the remaining failure belongs to downstream implementation, record that dependency in qualityAssessment.blockedBy and finish the current repair. Do not report a second validationDefect for the same downstream gap.',
        'If every current-phase output is already aligned, do not invent a file edit. A no-op handoff still requires the structured bugResolutionDisposition described below, including inspected downstream artifact paths; blockedBy text alone is insufficient.',
        'Record an explicit resolution plan and structured accepted delta. PM will propagate those exact affected artifacts through downstream Change Requests, then rerun the original verification gate.',
        '',
      ].join('\n')
    : '';
  const phaseDeliveryVerification = input.debugContext?.phaseDeliveryVerification
    ? [
        '## Phase delivery verification boundary',
        `phase: ${input.debugContext.phaseDeliveryVerification.phaseId}`,
        `finding: ${input.debugContext.phaseDeliveryVerification.findingCode}`,
        'PM routed a finding captured by the Phase delivery gate to this owning Step.',
        'Repair the current Step-owned root cause and pass this Step\'s deliverable and baseline gates.',
        'Do not require the complete live Phase scenario to pass inside this repair attempt. Runtime replays that scenario after the correction propagates through the affected V-model Steps.',
        'If a replay or exploratory command reveals a different external-source, requirement, dependency, or product failure, preserve that evidence as an independent finding; do not absorb it into this Bug or keep retrying the repaired symptom.',
        '',
      ].join('\n')
    : '';
  const validationContractDefect =
    input.ticket?.type === 'bug' && input.ticket.failure.code === VALIDATION_CONTRACT_DEFECT_CODE
      ? [
          '## validation-contract defect ownership',
          'The discovering role proved that the failed validation contract, paired test, or source-stage specification is defective; this is not an unchanged downstream implementation blocker.',
          'The current paired source Step owns the correction. Patch or rewrite only its affected declared output(s), preserve valid product behavior and assertions, and record a real incremental changelist.',
          'A read-only review with actions=[] cannot resolve this Bug or hand the unchanged validation defect downstream.',
          '',
        ].join('\n')
      : '';
  const bugNoopHandoffContract = input.ticket?.type === 'bug'
    ? [
        '## Bug no-op handoff contract',
        'A Bug may leave this source Step without a mutation only when concrete current-workspace evidence proves that every remaining affected artifact belongs downstream.',
        'Such a completion must return this exact top-level object: bugResolutionDisposition={outcome:"deferred",reasonCategory:"downstream-owned"|"external-dependency",rationale:"...",affectedArtifacts:["path"],evidence:["fact"]}.',
        'Every affectedArtifacts path must be outside this Step outputs and must have been loaded from the current workspace. A blockedBy sentence or free-form bugResolutionPlan alone cannot transfer ownership.',
        'If the defective artifact is a paired test, plan, contract, or other output owned by this Step, repair it here and do not return a deferred disposition.',
        '',
      ].join('\n')
    : '';
  const missingOutputPriority = initialMissingOutputs.length > 0
    ? [
        '## highest-priority required-output gate',
        'The following exact required outputs are missing at this attempt start:',
        initialMissingOutputs.map((output) => `- ${output}`).join('\n'),
        'Create these exact paths before rewriting outputs that already exist. ' +
          'A write/progress round that does not reduce this list is not progress.',
        '',
      ].join('\n')
    : '';
  const changeRequest = input.changeRequest;
  const repeatedDelta = adaptive && changeRequest?.description === changeRequest?.contractDelta.summary;
  const acceptedOutcomes = changeRequest && (adaptive
    ? [...new Set(changeRequest.contractDelta.after)].filter(item =>
      item !== changeRequest.description && item !== changeRequest.contractDelta.summary)
    : changeRequest.contractDelta.after);
  const changeRequestBlock = input.changeRequest
    ? [
        '## active change-request ticket',
        `id: ${input.changeRequest.id}`,
        `revision: ${input.changeRequest.revision}`,
        `state: ${input.changeRequest.state}`,
        `source tickets: ${input.changeRequest.sourceTicketIds.join(', ')}`,
        `objective: ${input.changeRequest.description}`,
        ...(repeatedDelta ? ['contract delta: see objective above.'] : [`contract delta: ${input.changeRequest.contractDelta.summary}`]),
        input.changeRequest.originFailures.length > 0
          ? `original failed gates:\n${renderOriginFailures(input.changeRequest.originFailures)}`
          : 'original failed gate: not recorded (dependency or quality CR)',
        'failing baseline / before:',
        truncate(input.changeRequest.contractDelta.before.join('\n'), 2600),
        'accepted outcome / after:',
        [...(acceptedOutcomes ?? []).map(item => `- ${item}`),
          ...(adaptive && (acceptedOutcomes?.length ?? 0) < input.changeRequest.contractDelta.after.length &&
            input.changeRequest.contractDelta.after.some(item => item === changeRequest?.description || item === changeRequest?.contractDelta.summary)
            ? ['- The matching objective or contract delta above is also an accepted outcome.'] : []),
        ].join('\n'),
        'affected artifacts:',
        ...input.changeRequest.contractDelta.affectedArtifacts.map((path) => `- ${path}`),
        'This CR carries an accepted upstream contract change. It is not an enhancement finding.',
        'This is incremental CR execution against the existing project baseline.',
        'Apply only the affected contract and artifacts for this Step. Preserve unrelated files and accepted behavior.',
        'If an affected artifact is owned by this Step, file or symbol existence alone is not completion. Compare the failing invocation and expected behavior with the actual artifact behavior, then either apply the minimal semantic delta or submit an explicit not-applicable decision.',
        'Classify the CR result structurally. Use reasonCategory="contract-applied" only with outcome="applied". For outcome="not-applicable", use exactly one of: "already-aligned", "outside-step-scope", "downstream-owned", or "diagnosis-contradicted".',
        'Ownership constrains that classification: if this Step owns every declared affected artifact, "downstream-owned" is invalid; if it owns any affected artifact, "outside-step-scope" is invalid. For a CR with an immutable original failed gate, "already-aligned" cannot close owned work without a successful executable verification of that failure.',
        'Use "diagnosis-contradicted" when evidence disproves the CR diagnosis or reveals that the original test/contract is defective. Supply a tool receipt from the original test scope or scenario. For a recorded Phase inspection failure, a read receipt for the failing inspector can support the submission. PM holds the CR and sends a frozen replay to the original verification Actor. Never hide a disproved CR premise in blockedBy.',
        'Every CR completion must include this exact top-level shape: changeRequestDisposition={outcome:"applied"|"not-applicable",reasonCategory:"contract-applied"|"already-aligned"|"outside-step-scope"|"downstream-owned"|"diagnosis-contradicted",rationale:"...",inspectedArtifacts:["path"],evidence:["fact"]}. All five fields are required; inspectedArtifacts and evidence must be JSON string arrays, never a single string. A not-applicable decision must inspect every affected artifact owned by this Step. Only outside-step-scope or downstream-owned delegates work and therefore must name that downstream work in qualityAssessment.blockedBy; blockedBy is also a JSON string array such as ["CODE owns src/main.ts"], never an array of objects. already-aligned and diagnosis-contradicted must not invent a blocker.',
        'The listed affected artifacts are where the change was recorded upstream, not the work assigned to you. Owning none of them settles nothing on its own: read them, then decide whether the change they carry requires a change in the artifacts this Step does own. An upstream decision to use a different external interface, data shape, or contract usually does. ' +
          `Read this concrete path first when available: ${input.changeRequest.contractDelta.affectedArtifacts[0] ?? '(no affected artifact was declared)'}. ` +
          'Return not-applicable only when nothing this Step owns has to change, and say in the rationale what you compared it against. Do not substitute this Step\'s report or plan for that inspection. Do not rewrite this Step outputs or call unavailable verification tools merely to manufacture progress; PM carries the CR to the next stage either way.',
        'Never add comments, whitespace, formatting, renames, or unrelated edits merely to manufacture mutation evidence. Such changes do not implement a CR.',
        'Do not regenerate the whole phase, project, design, or test suite.',
        '',
      ].join('\n')
    : '';
  const enhancementBlock = input.enhancement
    ? [
        '## active enhancement ticket',
        `id: ${input.enhancement.id}`,
        `kind: ${input.enhancement.enhancementKind}`,
        `finding: ${input.enhancement.finding}`,
        `affected artifacts: ${input.enhancement.affectedArtifacts.join(', ') || '(none declared)'}`,
        `verification step: ${input.enhancement.verificationStepId}`,
        'This finding is already registered and assigned. Implement it now; do not report the same finding again in qualityAssessment.findings.',
        'Completion requires a focused successful mutation of an artifact owned by this Step, followed by the gate evidence Runtime permits. ' +
          'If current workspace evidence proves the finding itself is invalid, return a concrete blocker instead of duplicating or silently closing it.',
        'Append or patch only the missing, incomplete, or below-threshold content in the affected artifacts listed above.',
        'Preserve accepted baseline behavior and artifacts. Do not regenerate the whole phase or project.',
        'For coverage gaps, use measured coverage evidence to add focused tests around uncovered production behavior. ' +
          'Do not rewrite accepted production code merely to inflate a metric.',
        'When this Enhancement is routed from a downstream verification Step, the current source Step only authors the focused test delta. ' +
          'After a real mutation, return completion/upstreamAlignment evidence with qualityAssessment.gaps=[].',
        input.baselineTestExecution === 'execute'
          ? 'Runtime will rerun this source Step\'s exact baseline suite. Do not replace its selectors or widen it to later verification-owned supplements.'
          : 'Executable baseline verification is deferred only because this correction still originates before CODE; record that precondition in blockedBy instead of inventing product code.',
        '',
      ].join('\n')
    : '';
  const workTicketBlock = input.ticket
    ? [
        '## active work ticket',
        `id: ${input.ticket.id}`,
        `type: ${input.ticket.type}`,
        `state: ${input.ticket.state}`,
        `parent: ${input.ticket.parentTicketId ?? 'none'}`,
        `acceptance: ${input.ticket.acceptance.join(' | ') || input.step.acceptance}`,
        'Complete only this ticket and its declared sub-tasks/artifacts.',
        '',
      ].join('\n')
    : '';
  const baselineText = tFor(locale).prompts.executorBaselineGate;
  const baselineGateBlock = (['REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN', 'CODE'] as const)
    .includes(input.step.phase as never)
    ? input.baselineTestExecution === 'defer'
      ? [
          '## development delivery gate',
          ...(input.step.deliveryGate?.checks ?? []).map((check) => `- ${check}`),
          baselineText.validateDeliverables,
          input.baselineTestExecutionReason === 'pre-code-correction'
            ? baselineText.preCodeCorrection
            : input.baselineTestExecutionReason === 'source-delivery'
              ? baselineText.sourceDelivery
            : input.baselineTestExecutionReason === 'contract-change'
              ? baselineText.contractChange
              : baselineText.initialPass,
          baselineText.keepTestsExecutable,
          baselineText.onlyExecutionDeferred,
          baselineText.blockedByNotGaps,
          '',
        ].join('\n')
      : [
          '## development delivery gate',
          ...(input.step.deliveryGate?.checks ?? []).map((check) => `- ${check}`),
          'Validate all declared stage deliverables, upstream alignment, solution evidence, and paired baseline test assets.',
          input.baselineTestExecutionReason === 'post-code-correction'
            ? 'This correction was triggered by S4 or a later Step. Product code exists, so execute the source Step\'s exact baseline selectors and require them to pass before redelivery.'
            : 'Product code exists for this gate. Execute the exact baseline test selectors supplied by Runtime and require them to pass before delivery.',
          '',
        ].join('\n')
    : '';

  // The metrics this Step's own gate asks for, rather than the phase table the model has to match
  // itself against. A CODE Step has no entry in that table, so a live run improvised: it measured
  // coverage nobody asked for, could not collect it, honestly reported the shortfall in `gaps`, and
  // the gate failed it — for volunteering. Saying "no metrics" is what makes the empty case explicit
  // instead of unstated.
  const requiredMetrics = Object.keys(resolveQualityGate(input.step).metrics);
  const metricContract = [
    '## quality metrics this Step must report',
    requiredMetrics.length > 0
      ? `qualityAssessment.metrics must carry: ${requiredMetrics.join(', ')}. ` +
        'A metric a concrete probe could not produce goes in unavailableMetrics with its cause in ' +
        'blockedBy — never in gaps, which the gate reads as a shortfall in this Step\'s own work.'
      : 'This Step\'s gate requires no metrics. Do not measure or report any, and do not record a ' +
        'gap about metrics — gaps are shortfalls in the work this Step owes, and no metric is owed.',
    ...((V_MODEL_TEST_PHASES as readonly string[]).includes(input.step.phase) ? [
      locale === 'zh'
        ? '针对本轮 run_tests 发现的缺陷，在每项 qualityAssessment.findings 的 testSelectors 中复制该缺陷对应的完整失败用例标识。无法核对归属时省略该字段。'
        : 'For defects from this run_tests result, put the exact failed case selectors for each finding in qualityAssessment.findings[].testSelectors. Omit it when the result does not establish which cases belong to the defect.',
    ] : []),
    '',
  ].join('\n');

  return [
    `# Step ${input.step.id} — ${input.step.title}`,
    `phase: ${input.step.phase}`,
    `work: ${work}`,
    `acceptance: ${input.step.acceptance}`,
    '',
    metricContract,
    missingOutputPriority,
    workTicketBlock,
    baselineGateBlock,
    enhancementBlock,
    changeRequestBlock,
    '## description',
    input.step.description,
    '',
    '## required outputs',
    input.step.outputs.map((output) => `- ${output}`).join('\n'),
    '',
    renderPhaseWriteBoundary(input.step),
    '',
    '## writable paths (tool allowlist)',
    input.ctx.allowedWrites.map((output) => `- ${output}`).join('\n'),
    '',
    input.ctx.inheritedTestAssets?.length
      ? `${tFor(locale).prompts.executorInheritedTests(pathList(input.ctx.inheritedTestAssets), pathList(input.ctx.contractBasisDocuments ?? []))}\n`
      : '',
    '## active model operation window',
    `context_window_tokens: ${input.ctx.contextWindowTokens ?? '(runtime default)'}`,
    `response_token_budget: ${input.ctx.responseTokenBudget ?? '(runtime default)'}`,
    `read_file_chunk_bytes: ${input.ctx.readChunkBytes ?? '(runtime default)'}`,
    `write_content_chunk_bytes: ${input.ctx.writeChunkBytes ?? '(runtime default)'}`,
    `tool_feedback_chars: ${input.ctx.feedbackCharBudget ?? '(runtime default)'}`,
    '',
    input.step.subTasks && input.step.subTasks.length > 0
      ? `## step subtasks (execute inside this macro Step)\n${renderStepSubTasks(input.step.subTasks, 0)}\n`
      : '',
    '## available tools',
    toolDocs || '(none)',
    '',
    input.step.inputs.length > 0
      ? `## inputs (already produced):\n${input.step.inputs.map((item) => `- ${item}`).join('\n')}\n`
      : '',
    debugRepairPacket,
    verificationScope,
    deferredVerificationScope,
    phaseDeliveryVerification,
    validationContractDefect,
    bugNoopHandoffContract,
    runtimeBlock,
    contextBlock
      ? `## context\nTreat these existing files as the current project truth. Extend or refactor them in place; do not replace the project with a tiny parallel implementation.\n\n${contextBlock}\n`
      : '',
    debugBlock,
    tFor(locale).prompts.executorUserPromptOutro,
  ].filter(Boolean).join('\n');
}

function isDebugRepairSnippet(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  return normalized.startsWith('src/') ||
    normalized.startsWith('tests/') ||
    /^(?:package\.json|tsconfig(?:\.[^/]+)?\.json|requirements(?:-[^/]+)?\.txt|pyproject\.toml)$/u.test(normalized) ||
    /^(?:config|src\/config)\/.+\.(?:json|toml|ya?ml)$/u.test(normalized);
}

function pathList(paths: readonly string[]): string {
  return paths.map((path) => `- ${path}`).join('\n');
}

function renderPhaseWriteBoundary(step: Step): string {
  if (!['REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN'].includes(step.phase)) return '';
  return [
    '## phase write boundary',
    'Only the paths listed under writable paths may be created or changed in this phase.',
    'REQUIREMENT_ANALYSIS, HIGH_LEVEL_DESIGN, and DETAILED_DESIGN own specifications and their paired executable tests; product implementation belongs to CODE.',
    'A paired test may import planned product source paths before those source files exist. Do not create src/** stubs, placeholder implementations, or production behavior merely to make those imports resolve in this phase.',
  ].join('\n');
}

function renderStepSubTasks(tasks: NonNullable<Step['subTasks']>, depth: number): string {
  const indent = '  '.repeat(depth);
  return tasks.flatMap((task) => {
    const outputs = task.outputs && task.outputs.length > 0 ? ` outputs=[${task.outputs.join(', ')}]` : '';
    const lines = [
      `${indent}- ${task.id}: ${task.title}${outputs}`,
      `${indent}  ${task.description}`,
    ];
    if (task.acceptance) lines.push(`${indent}  acceptance: ${task.acceptance}`);
    if (task.subTasks && task.subTasks.length > 0) lines.push(renderStepSubTasks(task.subTasks, depth + 1));
    return lines;
  }).join('\n');
}

function renderOriginFailures(
  failures: NonNullable<ExecutionPromptContext['changeRequest']>['originFailures'],
): string {
  return truncate(failures.map((failure) => {
    const evidence = failure.rawEvidenceRef ? ` evidence=${failure.rawEvidenceRef}` : '';
    return `- ${failure.failedStepType} [${failure.code}]: ${truncate(failure.summary, 700)}${evidence}`;
  }).join('\n'), 3200);
}

function truncate(value: string, limit: number): string {
  return value.length > limit
    ? value.slice(0, limit) + `\n... [truncated ${value.length - limit} chars]`
    : value;
}
