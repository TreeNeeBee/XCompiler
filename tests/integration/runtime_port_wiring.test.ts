import { setPromptTranslation } from '../../src/i18n/index.js';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { buildPlan } from '../../src/agents/planner.js';
import { DomainAttemptRunner } from '../../src/application/execution/attempt_runner.js';
import type { AttemptInput, ExecutionScope } from '../../src/application/execution/attempt_runner.js';
import type { AttemptWriteScope } from '../../src/application/execution/attempt_output_writes.js';
import { projectExecutionPlan } from '../../src/application/execution/execution_adapter.js';
import type { StepExecutor } from '../../src/agents/executor.js';
import type { Tool, ToolContext } from '../../src/tools/types.js';
import type { BusinessRequestInput } from '../../src/application/execution/business_request_input.js';
import { ProjectGraphPersistenceService } from '../../src/application/planning/project_graph_persistence_service.js';
import { buildPhasePlanFromCurrentPlan } from '../../src/application/planning/phase_plan_files.js';
import { ProjectOrchestrator } from '../../src/application/project_management/orchestrator.js';
import { TicketWorkflow } from '../../src/application/project_management/ticket_workflow.js';
import { TicketModelFeedbackService } from '../../src/application/project_management/ticket_model_feedback.js';
import { LLM_DYNAMIC_SCORES_FILE } from '../../src/llm/scores.js';
import { TicketRegistrationService } from '../../src/application/project_management/ticket_registration_service.js';
import { ProjectManagerIntakeService } from '../../src/application/project_management/project_manager_intake.js';
import { ProjectStateService } from '../../src/application/project_management/project_state_service.js';
import { bindTicketWorkspace } from '../../src/domain/tickets/ticket.js';
import { ProjectController } from '../../src/application/project_management/project_controller.js';
import { captureDeliveryScenario } from '../../src/application/delivery/project_audit.js';
import { QualityAssessmentService } from '../../src/application/execution/quality_assessment_service.js';
import type { TicketReviewPayload } from '../../src/application/execution/ticket_review_request.js';
import { RoleRegistry } from '../../src/application/project_management/role_registry.js';
import * as deliveryListings from '../../src/application/reporting/delivery_listing.js';
import { materializeProjectGraph } from '../../src/application/planning/project_graph_persistence_service.js';
import { createObjectId } from '../../src/domain/identity/object_id.js';
import {
  deliveryDocsForIteration,
  phaseDocForIteration,
  testPlanDocForIteration,
} from '../../src/domain/planning/document_contract.js';
import { type Phase } from '../../src/domain/planning/execution_plan.js';
import { DEFAULT_MODEL_POOLS, roleProfile } from '../../src/domain/workflow/role.js';
import { defaultRoleForStep, stepWork } from '../../src/domain/workflow/work.js';
import { reviseActor } from '../../src/domain/project_management/actor.js';
import { LLM_USER_SCORES_FILE } from '../../src/llm/scores.js';
import { phaseDeliveryGate } from '../../src/domain/quality/delivery_gate.js';
import { phaseGateDigest } from '../../src/domain/quality/phase_gate_execution.js';
import * as scenarioJudgement from '../../src/runtime/scenario_outcome.js';
import { GitService } from '../../src/workspace/git.js';
import { SubprocessSandbox } from '../../src/sandbox/subprocess.js';
import { FileDebugWiki } from '../../src/infrastructure/knowledge/file_debug_wiki.js';
import { FilePlanStore } from '../../src/infrastructure/planning/file_plan_store.js';
import { DomainObjectRepository } from '../../src/infrastructure/repository/domain_object_repository.js';
import { GitRepositoryService } from '../../src/infrastructure/git/git_repository_service.js';
import { runRunCommand } from '../../src/runtime/commands.js';
import { runExecute } from '../../src/runtime/run.js';
import { silentRuntimeIO } from '../../src/runtime/io.js';
import { isRuntimeRetainedCrCandidateCurrent } from '../../src/runtime/ticket_review.js';
import { createSandbox } from '../../src/sandbox/factory.js';
import type { Sandbox } from '../../src/sandbox/types.js';
import { ProjectContainer } from '../../src/workspace/project_container.js';
import { bugContracts } from '../helpers/ticket_fixtures.js';

// Provider discovery and environment installation are outside these wiring tests. Individual
// cases below name the controlled workflow boundary; Runtime composition and file adapters remain real.
vi.mock('../../src/llm/preflight.js', () => ({
  preflightProviders: vi.fn(async () => ({
    zeroed: [], unreachable: [], revived: [], autoAdded: {}, tags: {},
  })),
}));
vi.mock('../../src/sandbox/factory.js', () => ({ createSandbox: vi.fn() }));

it('proves reused CR evidence only in its clean registered Git worktree', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-current-cr-candidate-'));
  try {
    const container = new ProjectContainer(root);
    const canonical = container.canonical().workspace;
    await canonical.ensure('.');
    const canonicalGit = new GitRepositoryService(canonical.root);
    await canonicalGit.ensureRepository({ name: 'CR Candidate', email: 'fixture@example.invalid' }, { initialBranch: 'master' });
    const delivery = { candidateRevision: await canonicalGit.head() };
    const canonicalBinding = {
      kind: 'canonical', relativePath: 'worktrees/master', branch: 'master', revision: delivery.candidateRevision,
      reason: 'recovered', boundAt: new Date().toISOString(),
    } as const;
    const prove = (workspaceBinding: Parameters<typeof isRuntimeRetainedCrCandidateCurrent>[2]['workspaceBinding']) =>
      isRuntimeRetainedCrCandidateCurrent(container, canonicalGit, { workspaceBinding }, delivery);
    await expect(prove(canonicalBinding)).resolves.toBe(true);
    await canonical.writeFile('uncommitted.txt', 'Change after the assessed candidate\n');
    await expect(prove(canonicalBinding)).resolves.toBe(false);

    const ticketId = randomUUID();
    const branch = 'xcompiler/ticket/' + ticketId;
    const linked = container.ticket(ticketId, branch).workspace.root;
    await fs.mkdir(path.dirname(linked), { recursive: true });
    await canonicalGit.addWorktree({ path: linked, branch, startPoint: delivery.candidateRevision });
    const linkedBinding = { ...canonicalBinding, kind: 'ticket', branch, relativePath: 'worktrees/tickets/' + ticketId } as const;
    await expect(prove(linkedBinding)).resolves.toBe(true);
    await expect(prove({ ...linkedBinding, branch: 'unrelated' })).resolves.toBe(false);
    await fs.symlink(linked, path.join(container.worktreesRoot, 'redirected'));
    await expect(prove({ ...linkedBinding, relativePath: 'worktrees/redirected' })).resolves.toBe(false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('Runtime initializes the configured knowledge store', () => {
  it.each(['count', 'workspace-cache', 'home-cache', 'different-failure', 'different-input', 'legacy'] as const)('checks an authorized frozen inspection correction before normal scheduling (%s)', async mode => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-inspection-')));
    try {
      vi.stubEnv('XC_PATH', path.join(root, 'installation'));
      vi.stubEnv('XCOMPILER_PATH', path.join(root, 'installation'));
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('.');
      const git = new GitService(workspace);
      await git.ensureRepo();
      await workspace.writeFile('export.cjs', "const fs=require('node:fs'); fs.writeFileSync('data.json', JSON.stringify([fs.existsSync('prior-sample.json') ? null : 'header', 'a', 'b']));");
      const inspector = (mode === 'count' || mode === 'different-failure' || mode === 'different-input' || mode === 'legacy')
        ? "const rows=JSON.parse(require('node:fs').readFileSync(process.argv[2])); if (!rows[0] || (require('node:fs').existsSync('format.json') && !JSON.parse(require('node:fs').readFileSync('format.json')).header)) {console.error('missing header'); process.exitCode=1;} else if (rows.length !== Number(process.argv[4])) {console.error('count mismatch at ' + process.cwd()); process.exitCode = 1;}"
        : `const fs = require('node:fs'), path = require('node:path');
           const dir = ${mode === 'workspace-cache' ? 'process.cwd()' : 'process.env.HOME'};
           fs.mkdirSync(dir, { recursive: true });
           const cache = path.join(dir, 'count.cache');
           if (!fs.existsSync(cache)) { fs.writeFileSync(cache, 'ready'); console.error('cache cold'); process.exitCode = 1; }`;
      await workspace.writeFile('inspect.cjs', inspector);
      if (mode === 'different-input') await workspace.writeFile('format.json', '{"header":true}');
      const revision = await git.snapshot(createObjectId(), 0, 'frozen scenario');
      const draft = runtimePlan();
      const gate = draft.implementationPhases[0]!.deliveryGate!;
      const scenario = { ...gate.scenarios[0]!, execution: { command: 'node', args: ['export.cjs'] },
        ...(mode === 'different-input' ? { inputs: ['format.json'] } : {}),
        expected: 'Two records and a header.', inspect: [{ command: 'node', args: ['inspect.cjs', 'data.json', '--rows', '2'] }] };
      gate.scenarios = [scenario];
      const graph = materializeProjectGraph({ draft, topic: 'Export two records.', projectName: 'inspection' });
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const phase = await new ProjectStateService(repository).transitionPhase(graph.phases[0]!, 'in_progress');
      const code = 'incorrect-row-count';
      if (mode === 'different-failure') await workspace.writeFile('prior-sample.json', '{}');
      if (mode === 'different-input') await workspace.writeFile('format.json', '{"header":false}');
      const scene = await captureDeliveryScenario(new SubprocessSandbox({ ws: workspace,
        environmentRoot: path.join(root, 'initial-env'),
        limits: { cpu: 1, memory_mb: 128, wall_seconds: 10, network: 'off' } }), scenario, mode === 'legacy' ? undefined : workspace);
      expect(scene.inspections![0]!.exitCode).toBe(1);
      expect(!!scene.inspections![0]!.observedFiles?.some(file => file.path === 'data.json')).toBe(mode !== 'legacy');
      await fs.rm(workspace.abs('data.json'));
      if (mode === 'different-failure') await fs.rm(workspace.abs('prior-sample.json'));
      if (mode === 'different-input') await workspace.writeFile('format.json', '{"header":true}');
      if (mode === 'workspace-cache') await fs.rm(workspace.abs('count.cache'));
      const digest = phaseGateDigest(phase.deliveryGate!);
      const failed = await new QualityAssessmentService(repository).assessPhase({ phase, passed: false,
        evidence: ['Inspector failed.'], findings: [{ category: 'test-defect', target: 'code', code,
          summary: 'Inspector counts the header.', evidence: ['Two rows and a header.'], affectedArtifacts: [], dependencyPackages: [] }],
        phaseGateExecution: { gateDigest: digest, candidateRevision: revision, scenes: [scene], scenarioFindings: [{ code, scenarioName: scenario.name }] },
      });
      const request = { phaseId: phase.id, expectedPhaseRevision: phase.revision, expectedGateDigest: digest,
        failedAssessmentId: failed.id, candidateRevision: revision, findingCode: code, scenarioName: scenario.name,
        inspectionIndex: 0, argumentIndex: 3, previousValue: '2', replacementValue: '3', artifactPath: 'data.json', reason: 'Count the header once.' };
      const file = path.join(root, 'correction.json');
      await fs.writeFile(file, JSON.stringify(request));
      const planPath = container.control.abs('plan.P1.json');
      await new FilePlanStore().savePlan(planPath, draft);
      const command = { workspace: container.root, planArg: planPath, configPath: await writeConfig(root),
        debugWikiPath: path.join(root, 'wiki'), phaseGateCorrectionPath: file, recordReplayMode: 'off' } as const;
      // Use a temporary host home so an inheriting subprocess exposes cross-arm cache leaks safely.
      vi.stubEnv('HOME', path.join(root, 'inherited-home'));
      vi.mocked(createSandbox).mockClear().mockImplementation((_cfg, ws, environmentRoot, _audit, _lang, _cache, options) => {
        const sandbox = new SubprocessSandbox({ ws, environmentRoot, inheritEnv: mode === 'home-cache', privateStorage: options?.privateStorage,
          limits: { cpu: 1, memory_mb: 128, wall_seconds: 10, network: 'off' } });
        vi.spyOn(sandbox, 'build').mockResolvedValue({ rebuilt: false, reason: 'Node built-ins only.' });
        return sandbox;
      });
      const judge = vi.spyOn(scenarioJudgement, 'judgeRuntimeScenarioOutcome').mockResolvedValue({
        ok: true, reason: 'Two records remain.', evidence: ['Both inspections ran on the same file.'],
      });
      const stop = new Error('Reached normal scheduling after correction');
      const scheduled = vi.spyOn(ProjectOrchestrator.prototype, 'run').mockRejectedValue(stop);
      const denied = await runRunCommand({ ...command, io: { ...silentRuntimeIO, permissionPolicy: 'request',
        requestPermission: async request => ({ approved: request.operationType !== 'network_access', reason: 'Fixture permission decision' }) } });
      if (mode === 'legacy') {
        expect(denied).toMatchObject({ status: 'error', message: expect.stringContaining('Rerun the original Phase gate') });
        expect(createSandbox).not.toHaveBeenCalled();
        expect(judge).not.toHaveBeenCalled();
        await repository.load();
        expect(await repository.read(failed.id)).toEqual(failed);
        expect(await repository.read(phase.id)).toEqual(phase);
        return;
      }
      expect(denied).toMatchObject({ status: 'error', message: expect.stringContaining('network_access') });
      expect(judge).not.toHaveBeenCalled();
      expect(scheduled).not.toHaveBeenCalled();
      await repository.load();
      expect(await repository.read(phase.id)).toEqual(phase);
      const applied = await runRunCommand({ ...command, io: { ...silentRuntimeIO, permissionPolicy: 'auto' } });
      if (mode !== 'count') {
        expect(applied).toMatchObject({ status: 'error', message: expect.stringContaining(mode === 'different-failure' || mode === 'different-input' ? 'inputs do not match' : 'frozen replay') });
        expect(scheduled).not.toHaveBeenCalled();
        expect(judge).not.toHaveBeenCalled();
        await repository.load();
        expect(await repository.read(phase.id)).toEqual(phase);
        return;
      }
      expect(applied).toMatchObject({ status: 'error', message: stop.message });
      expect(judge).toHaveBeenCalledTimes(1);
      await repository.load();
      expect(await repository.read(phase.id)).toMatchObject({ deliveryGateCorrections: [{ failedAssessmentId: failed.id,
        evidence: { originalScene: { inspections: [{ exitCode: 1 }] }, correctedScene: { inspections: [{ exitCode: 0 }] } } }] });
      const correctedPhase = await repository.read(phase.id);
      if (correctedPhase.objectType !== 'phase') throw new Error('Expected the corrected Phase');
      const replayed = correctedPhase.deliveryGateCorrections![0]!.evidence.originalScene.inspections![0]!;
      expect(replayed.stderrTail).toContain('count mismatch at ');
      expect(replayed.stderrTail).not.toBe(scene.inspections![0]!.stderrTail);
      expect(await workspace.exists('data.json')).toBe(false);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it.each([
    'after-application', 'before-delivery', 'after-delivery', 'before-propagation',
    'after-failed-propagation', 'after-failed-propagation-by-ticket', 'after-invalid-propagation',
  ] as const)(
    'closes a CR at its target gate and recovers its separate propagation request at the Run boundary (%s)', async interruptionPoint => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-review-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map(key => process.env[key]);
    const calls: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const invalidReferences = interruptionPoint === 'after-invalid-propagation';
    const retryByTicket = invalidReferences || interruptionPoint === 'after-failed-propagation-by-ticket';
    const failedPropagation = interruptionPoint === 'after-failed-propagation' || retryByTicket;
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        if (!body) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"data":[]}'); return; }
        const parsed = JSON.parse(body) as typeof calls[number];
        calls.push(parsed);
        const payload = JSON.parse(parsed.messages.at(-1)!.content) as TicketReviewPayload;
        response.writeHead(200, { 'content-type': 'application/json' });
        if (failedPropagation && !invalidReferences && calls.length === 1) {
          response.end(JSON.stringify({ model: parsed.model, choices: [{ index: 0,
            message: { content: null, reasoning: 'Unfinished reasoning' }, finish_reason: 'length' }] }));
          return;
        }
        const nextStep = invalidReferences && calls.length > 1
          ? (JSON.parse(payload.evidence.find(item => item.ref === 'eligible-downstream-steps')!.content) as
            [{ id: string; outputs: string[] }])[0] : undefined;
        response.end(JSON.stringify({ model: parsed.model, choices: [{ index: 0, message: { content: JSON.stringify({
          kind: 'ticket-propagation', reason: 'The closed change has no further downstream impact',
          evidenceRefs: invalidReferences && calls.length === 1 ? ['unknown-assessment-ref'] : [payload.subjectId],
          propagation: nextStep ? { targetStepId: nextStep.id, summary: 'Verify the accepted candidate downstream',
            affectedArtifacts: nextStep.outputs, implementationPlan: ['Run the frozen tests'], verificationGate: ['Tests pass'] } : null,
        }) }, finish_reason: 'stop' }] }));
      });
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      process.env.XC_PATH = path.join(root, 'installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('src');
      await workspace.writeFile('src/main.py', 'print("accepted candidate")\n');
      const runGit = async (...args: string[]) => (await promisify(execFile)('git', ['-C', workspace.root, ...args])).stdout;
      await runGit('init');
      await runGit('config', 'user.name', 'Runtime review fixture');
      await runGit('config', 'user.email', 'fixture@example.invalid');
      await runGit('add', 'src/main.py');
      await runGit('commit', '-m', 'candidate');
      const revision = (await runGit('rev-parse', 'HEAD')).trim();
      const draft = runtimePlan();
      const graph = materializeProjectGraph({ draft, topic: 'Deliver a small reporting utility.', projectName: 'runtime-review' });
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const reporting = graph.steps.find(step => step.type === 'DETAILED_DESIGN')!;
      const target = graph.steps.find(step => step.type === 'CODE')!;
      const registration = new TicketRegistrationService(repository);
      const creator = await registration.actorById(await registration.discovererActorIdForStep(reporting.id));
      await repository.update(reviseActor(creator, { modelPool: 'reporter' }), creator.state);
      const workflow = new TicketWorkflow(repository);
      const source = await workflow.storyForStep(reporting.id);
      const ticket = await workflow.openChangeRequest({
        changeKind: 'work-correction', creatorActorId: creator.id, sourceTicketIds: [source.id],
        triggerStepId: reporting.id, sourceStepId: reporting.id, targetStepId: target.id, propagationStepIds: [target.id],
        contractDelta: { summary: 'Implement the accepted output', before: ['Missing output'], after: ['Accepted output'], affectedArtifacts: ['src/main.py'] },
        implementationPlan: ['Implement the declared output'], verificationGate: ['The output matches the contract'],
      });
      const assigned = await registration.routeAndAssign(ticket.id);
      const interruption = new Error('Interrupt before downstream propagation');
      const controller = new ProjectController(repository, { reviewTicket: async () => { throw interruption; } });
      const work = await controller.start({ phase: graph.phases[0]!, step: target, ticket: assigned.ticket });
      const kpis = await Promise.all(work.step.kpiIds.map(id => repository.read(id)));
      const assessment = await new QualityAssessmentService(repository).assessStep({ step: work.step,
        metrics: kpis.flatMap(kpi => kpi.objectType === 'kpi' ? [{ metric: kpi.metric, value: kpi.target }] : []),
      });
      await new TicketModelFeedbackService(repository).recordAttempt(work, {
        ok: true, assessment, commit: revision, changedFiles: ['src/main.py'], wikiEntryIds: [], testOutcomes: [],
        executor: { success: true, rounds: 1, toolCalls: [], metrics: { rounds: 1, parseFailures: 0,
          repeatedTurns: 0, toolFailRatio: 0, progressRatio: 1, healthScore: 1, providers: ['local'] } },
      });
      const deliver = TicketWorkflow.prototype.deliverForReview;
      const interruptedDelivery = interruptionPoint === 'after-delivery'
        ? vi.spyOn(TicketWorkflow.prototype, 'deliverForReview').mockImplementation(async function (this: TicketWorkflow, input) {
          await deliver.call(this, input);
          throw interruption;
        })
        : undefined;
      const commit = repository.commit.bind(repository);
      const interruptedCommit = interruptionPoint === 'after-application' || interruptionPoint === 'before-delivery'
        ? vi.spyOn(repository, 'commit').mockImplementation(async objects => {
          if (objects.some(object => object.objectType === 'ticket' && object.id === ticket.id &&
            (interruptionPoint === 'after-application' ? object.solution?.status === 'proposed' : object.state === 'deliver'))) {
            throw interruption;
          }
          return commit(objects);
        })
        : undefined;
      const completion = controller.completeChangeRequestStep({ work, qualityAssessmentId: assessment.id,
        summary: 'Implemented output', entries: [{ path: 'src/main.py', operation: 'create' }], commit: revision,
      });
      const locallyClosed = interruptionPoint === 'before-propagation' || failedPropagation;
      if (locallyClosed) {
        await expect(completion).resolves.toMatchObject({ closed: true });
        await expect(controller.resumePropagation(ticket.id)).rejects.toBe(interruption);
      } else {
        await expect(completion).rejects.toBe(interruption);
      }
      interruptedDelivery?.mockRestore();
      interruptedCommit?.mockRestore();
      const interrupted = await repository.read(ticket.id);
      if (interrupted.objectType !== 'ticket' || interrupted.type !== 'change-request') throw new Error('Missing interrupted CR');
      expect(interrupted).toMatchObject({ attempts: 1, acceptanceRecords: [], applications: [
        { stepId: target.id, verificationAssessmentId: assessment.id },
      ] });
      expect(interrupted.deliveries).toHaveLength(interruptedCommit ? 0 : 1);
      if (locallyClosed) {
        expect(interrupted).toMatchObject({
          state: 'closed', reporterActorId: assigned.assignment.assigneeActorId,
          propagationReview: { actorId: creator.id, deliveryRequestId: interrupted.deliveries[0]!.requestId },
        });
        expect(interrupted.propagationReview?.completedAt).toBeUndefined();
      }
      await workspace.writeFile('src/main.py', 'print("later working tree edit")\n');
      const planPath = container.control.abs('plan.P1.json');
      await new FilePlanStore().savePlan(planPath, draft);
      const configPath = await writeConfig(root, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
      const config = YAML.parse(await fs.readFile(configPath, 'utf8'));
      config.llm.providers.reporter = { ...config.llm.providers.local, model: 'reporter-model' };
      config.llm.pools.reporter = ['reporter'];
      await fs.writeFile(configPath, YAML.stringify(config));
      await fs.writeFile(path.join(root, LLM_DYNAMIC_SCORES_FILE), 'local: 0.5\n');
      const unexpectedExecution = vi.fn(async (): Promise<never> => { throw new Error('Propagation recovery does not run project commands'); });
      vi.mocked(createSandbox).mockReturnValue({ kind: 'subprocess', build: vi.fn(async () => ({ rebuilt: false, reason: 'Preparation outside this fixture' })),
        exec: unexpectedExecution, runProgram: unexpectedExecution, runTests: unexpectedExecution, installDeps: unexpectedExecution });
      const stop = new Error('Stop before subsequent Step execution');
      vi.spyOn(DomainAttemptRunner.prototype, 'run').mockRejectedValue(stop);
      const command = { workspace: container.root, planArg: planPath, configPath,
        debugWikiPath: path.join(root, 'debug-wiki'), io: { ...silentRuntimeIO, permissionPolicy: 'auto' }, recordReplayMode: 'off' } as const;
      const failedRequestId = failedPropagation ? interrupted.propagationReview?.requestId : undefined;
      if (failedPropagation) expect(failedRequestId).toBeDefined();
      if (failedRequestId) {
        const failure = invalidReferences ? 'evidence references do not match' : 'only reasoning';
        expect(await runRunCommand(command)).toMatchObject({ status: 'error', message: expect.stringContaining(failure) });
        expect(await runRunCommand(command)).toMatchObject({ status: 'error', message: expect.stringContaining(
          invalidReferences ? failure : failedRequestId,
        ) });
        const unrelated = randomUUID();
        expect(await runRunCommand({ ...command, retryCrReviewRequestId: unrelated })).toMatchObject({
          status: 'error', exitCode: 7, message: expect.stringContaining(unrelated),
        });
        expect(calls).toHaveLength(1);
        await repository.load();
        expect(await repository.read(ticket.id)).toMatchObject({ state: 'closed', attempts: interrupted.attempts,
          deliveries: interrupted.deliveries, acceptanceRecords: [], propagationReview: interrupted.propagationReview });
      }
      const retry = retryByTicket ? { retryCrTicket: ticket.name } : { retryCrReviewRequestId: failedRequestId };
      const result = await runRunCommand({ ...command, ...retry });
      expect(result).toMatchObject({ status: 'error', message: stop.message });
      expect(calls).toHaveLength(failedRequestId ? 2 : 1);
      expect(calls.every(call => call.model === 'reporter-model')).toBe(true);
      if (failedRequestId) expect(calls[1]!.messages).toEqual(calls[0]!.messages);
      const payload = JSON.parse(calls.at(-1)!.messages.at(-1)!.content) as TicketReviewPayload;
      expect(payload).toMatchObject({ kind: 'ticket-propagation', subjectId: ticket.id, candidateIdentity: revision });
      expect(payload.evidence).toContainEqual({ ref: `${revision}:src/main.py`, content: 'print("accepted candidate")\n' });
      await repository.load();
      const accepted = await repository.read(ticket.id);
      if (accepted.objectType !== 'ticket' || accepted.type !== 'change-request') throw new Error('Missing accepted CR');
      expect(accepted.deliveries).toHaveLength(1);
      const delivery = accepted.deliveries[0]!;
      expect(delivery).toMatchObject({ assessmentId: assessment.id, candidateRevision: revision,
        changelistId: interrupted.applications[0]!.changelistId });
      if (interrupted.deliveries[0]) expect(delivery).toEqual(interrupted.deliveries[0]);
      expect(accepted).toMatchObject({ state: 'closed', reporterActorId: assigned.assignment.assigneeActorId, attempts: interrupted.attempts,
        applications: interrupted.applications, acceptanceRecords: [],
        stageClosure: { deliveryRequestId: delivery.requestId },
        propagationReview: { actorId: creator.id, deliveryRequestId: delivery.requestId, completedAt: expect.any(String) },
      });
      if (failedRequestId) {
        expect(await runRunCommand({ ...command, ...retry })).toMatchObject({
          status: 'error', exitCode: 7, message: expect.stringContaining(retryByTicket ? ticket.name : failedRequestId),
        });
        expect(calls).toHaveLength(2);
      }
      const scored = YAML.parse(await fs.readFile(path.join(root, LLM_DYNAMIC_SCORES_FILE), 'utf8'));
      expect(scored.scores?.local).toBeCloseTo(0.6);
      expect(Object.keys(scored.ticketEvents)).toHaveLength(1);
      // Recreate the interruption between persisting the score and acknowledging its outbox event.
      const feedbackEvent = (await repository.list({ objectType: 'domain-event', projectId: graph.project.id }))
        .find(event => event.objectType === 'domain-event' && Object.hasOwn(scored.ticketEvents, event.id));
      if (!feedbackEvent || feedbackEvent.objectType !== 'domain-event') throw new Error('Missing score event');
      await repository.update({ ...feedbackEvent, revision: feedbackEvent.revision + 1, status: 'pending',
        publishedAt: undefined }, 'pending');

      expect(await runRunCommand(command)).toMatchObject({ status: 'error', message: stop.message });
      const replayed = YAML.parse(await fs.readFile(path.join(root, LLM_DYNAMIC_SCORES_FILE), 'utf8'));
      expect(replayed).toEqual(scored);
      await repository.load();
      expect(await repository.read(feedbackEvent.id)).toMatchObject({ status: 'published' });
      if (invalidReferences) {
        const children = (await repository.list({ objectType: 'ticket', projectId: graph.project.id })).filter(
          candidate => candidate.objectType === 'ticket' && candidate.type === 'change-request' &&
            candidate.parentChangeRequestId === ticket.id,
        );
        expect(children).toHaveLength(1);
        expect(calls).toHaveLength(2);
      }
      expect(unexpectedExecution).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['needs-evidence', 'dismissed', 'interrupted-recheck', 'failed-model-retry'] as const)('resumes a %s CR diagnosis with original selectors and immutable candidate artifacts', async mode => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-cr-diagnosis-replay-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map(key => process.env[key]);
    const calls: Array<{ model: string; payload: TicketReviewPayload }> = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        if (!body) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"data":[]}'); return; }
        const input = JSON.parse(body) as { model: string; messages: Array<{ content: string }> };
        const payload = JSON.parse(input.messages.at(-1)!.content) as TicketReviewPayload;
        calls.push({ model: input.model, payload });
        if (mode === 'failed-model-retry' && calls.length === 1) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Temporary test endpoint failure' } }));
          return;
        }
        const proof = payload.evidence.find(item => item.ref.startsWith('verification-replay:'));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: input.model, choices: [{ index: 0, finish_reason: 'stop',
          message: { content: JSON.stringify({ kind: 'problem-confirmation', decision: 'dismissed',
            reason: 'The replay does not verify the development claim.',
            evidenceRefs: [proof?.ref ?? 'original-finding'], ticketType: null, targetStepId: null }) },
        }] }));
      });
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      process.env.XC_PATH = path.join(root, 'installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      const testFile = 'tests/test_integration_p1.py';
      const exactSelector = `${testFile}::test_output_contract`;
      const candidateText = 'def test_output_contract():\n    assert False, "candidate marker"\n';
      const mainText = 'def test_output_contract():\n    assert True\n';
      const gitAt = async (directory: string, ...args: string[]) => (await promisify(execFile)('git', ['-C', directory, ...args])).stdout.trim();
      await workspace.ensure('tests');
      await workspace.writeFile(testFile, candidateText);
      await gitAt(workspace.root, 'init', '-b', 'master');
      await gitAt(workspace.root, 'config', 'user.name', 'Runtime replay fixture');
      await gitAt(workspace.root, 'config', 'user.email', 'fixture@example.invalid');
      await gitAt(workspace.root, 'add', testFile);
      await gitAt(workspace.root, 'commit', '-m', 'Candidate requiring original replay');
      const revision = await gitAt(workspace.root, 'rev-parse', 'HEAD');
      await workspace.writeFile(testFile, mainText);
      await gitAt(workspace.root, 'commit', '-am', 'Advance canonical away from candidate');
      const mainRevision = await gitAt(workspace.root, 'rev-parse', 'HEAD');

      const draft = runtimePlan();
      const graph = materializeProjectGraph({ draft, topic: 'Deliver a small reporting utility.', projectName: 'runtime-replay' });
      const phase = graph.phases[0]!;
      const sourceStep = graph.steps.find(step => step.type === 'DETAILED_DESIGN')!;
      const code = graph.steps.find(step => step.type === 'CODE')!;
      const verifier = graph.steps.find(step => step.type === 'INTEGRATION_TEST')!;
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const registration = new TicketRegistrationService(repository);
      const reporter = await registration.actorById(await registration.discovererActorIdForStep(verifier.id));
      await repository.update(reviseActor(reporter, { modelPool: 'reporter' }), reporter.state);
      const workflow = new TicketWorkflow(repository);
      const originalFailure = { category: 'test' as const, code: 'test_command_failed', operation: 'run_tests', testSelectors: [exactSelector] };
      const bug = await workflow.openBug({
        creatorActorId: reporter.id, failedStep: verifier, targetStep: sourceStep, verificationStep: verifier,
        kind: 'test-failure', severity: 'high', message: 'The original integration test did not pass.',
        summary: 'The original integration test did not pass.', category: originalFailure.category,
        code: originalFailure.code, retryable: true, switchProvider: false, correlationId: createObjectId(),
        ...bugContracts(verifier, sourceStep, verifier, originalFailure),
      });
      const request = await workflow.openChangeRequest({
        changeKind: 'work-correction', creatorActorId: reporter.id, sourceTicketIds: [bug.id],
        triggerStepId: verifier.id, sourceStepId: sourceStep.id, targetStepId: code.id, propagationStepIds: [code.id],
        contractDelta: { summary: 'Resolve the failed integration contract', before: ['Failed original case'],
          after: ['Corrected original case'], affectedArtifacts: ['src/main.py'] },
        implementationPlan: ['Implement the declared output'], verificationGate: ['The output matches the contract'],
      });
      await new ProjectStateService(repository).transitionPhase(phase, 'in_progress');
      await repository.update(bindTicketWorkspace(request, { kind: 'ticket', relativePath: 'worktrees/tickets/candidate',
        branch: 'candidate', revision, reason: 'initial', boundAt: new Date().toISOString() }), request.state);
      const initialDecision = mode === 'needs-evidence' ? 'needs-evidence' : 'dismissed';
      const interrupted = new Error('Stop before the executable replay');
      const pendingController = new ProjectController(repository, {
        reviewTicket: async () => ({ kind: 'problem-confirmation', decision: initialDecision, reason: 'Original diagnosis verdict.',
          evidenceRefs: ['original-finding'], ticketType: null, targetStepId: null }),
        retestProblem: async () => { throw interrupted; },
      });
      const intake = pendingController.intakeProblems({ projectId: graph.project.id, phaseId: phase.id,
        origin: 'change-request-contradiction', sourceTicketId: request.id, candidateIdentity: revision,
        correlationId: request.source.correlationId, reports: [{
          category: 'test-defect', code: 'validation_contract_defect', target: 'integration-test',
          summary: 'Development questions the original test.', evidence: ['Compare the retained gate against the immutable candidate.'],
          affectedArtifacts: [], dependencyPackages: [],
        }],
      });
      if (mode === 'needs-evidence') await expect(intake).rejects.toBe(interrupted);
      else expect(await intake).toEqual([]);
      const pending = await repository.read(phase.id);
      if (pending.objectType !== 'phase') throw new Error('Missing pending review Phase');
      const [review] = pending.problemReviews;
      expect(review?.rounds[0]?.verdict?.decision).toBe(initialDecision);
      if (mode === 'interrupted-recheck') {
        await expect(new ProjectManagerIntakeService(repository, {
          readProblemArtifacts: async () => [], retestProblem: async () => { throw interrupted; },
        }).recheckDiagnosis(phase.id, review!.id)).rejects.toBe(interrupted);
        await repository.load();
        expect(await repository.read(phase.id)).toMatchObject({ problemReviews: [{
          recheck: { afterRequestId: review!.rounds[0]!.requestId }, rounds: review!.rounds,
        }] });
      }

      const planPath = container.control.abs('plan.P1.json');
      await new FilePlanStore().savePlan(planPath, draft);
      const configPath = await writeConfig(root, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
      const config = YAML.parse(await fs.readFile(configPath, 'utf8'));
      config.llm.providers.reporter = { ...config.llm.providers.local, model: 'original-verifier' };
      config.llm.pools.reporter = ['reporter'];
      await fs.writeFile(configPath, YAML.stringify(config));

      const observations: Array<{ root: string; head: string; branch: string; text: string; args: string[] }> = [];
      const noOtherExecution = vi.fn(async (): Promise<never> => { throw new Error('Unexpected project execution in replay fixture'); });
      vi.mocked(createSandbox).mockImplementation((_config, candidate) => ({
        kind: 'subprocess',
        build: async () => ({ rebuilt: false, reason: 'Installation is outside the replay fixture' }),
        runTests: async (args = []) => {
          observations.push({ root: candidate.root, head: await gitAt(candidate.root, 'rev-parse', 'HEAD'),
            branch: await gitAt(candidate.root, 'rev-parse', '--abbrev-ref', 'HEAD'),
            text: await candidate.readFile(testFile), args });
          return { exitCode: 1, stdout: 'Candidate marker from the original test', stderr: '', timedOut: false, durationMs: 0 };
        },
        exec: noOtherExecution, runProgram: noOtherExecution, installDeps: noOtherExecution,
      }));
      const runAttempt = vi.spyOn(DomainAttemptRunner.prototype, 'run').mockRejectedValue(new Error('Stop after replaying the retained review'));
      const command = { workspace: container.root, planArg: planPath, configPath, debugWikiPath: path.join(root, 'debug-wiki'),
        io: { ...silentRuntimeIO, permissionPolicy: 'auto' }, recordReplayMode: 'off' } as const;
      await runRunCommand({ ...command, recheckCrDiagnosisId: mode === 'dismissed' || mode === 'failed-model-retry' ? review!.id : undefined });
      if (mode === 'failed-model-retry') {
        await repository.load();
        const failedPhase = await repository.read(phase.id);
        if (failedPhase.objectType !== 'phase') throw new Error('Missing Phase');
        const saved = failedPhase.problemReviews[0]!;
        const failedRequestId = saved.rounds[1]!.requestId;
        expect(saved.rounds).toHaveLength(2);
        expect(saved.rounds[1]!.verdict).toBeUndefined();
        expect(await runRunCommand(command)).toMatchObject({ status: 'error', message: expect.stringContaining('ticket_review_unfinished_request') });
        expect(await runRunCommand({ ...command, retryCrDiagnosisRequestId: randomUUID() })).toMatchObject({ status: 'error', exitCode: 7 });
        expect(calls).toHaveLength(1);
        await runRunCommand({ ...command, retryCrDiagnosisRequestId: failedRequestId });
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual(calls[0]);
      }
      if (mode !== 'needs-evidence') {
        expect(runAttempt).not.toHaveBeenCalled();
        // A plain restart retains the stop; it does not send the review or consume an S4 attempt.
        await runRunCommand({ workspace: container.root, planArg: planPath, configPath, debugWikiPath: path.join(root, 'debug-wiki'),
          io: { ...silentRuntimeIO, permissionPolicy: 'auto' }, recordReplayMode: 'off' });
        expect(runAttempt).not.toHaveBeenCalled();
      }
      expect(noOtherExecution).not.toHaveBeenCalled();
      expect(observations).toHaveLength(1);
      expect(observations[0]).toMatchObject({ head: revision, branch: 'HEAD', text: candidateText, args: [exactSelector] });
      const checkout = observations[0]!.root;
      expect(path.relative(container.worktreesRoot, checkout)).toMatch(/^gates\//u);
      await expect(fs.stat(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await gitAt(workspace.root, 'rev-parse', 'HEAD')).toBe(mainRevision);
      expect(await workspace.readFile(testFile)).toBe(mainText);

      expect(calls).toHaveLength(mode === 'failed-model-retry' ? 2 : 1);
      expect(calls[0]).toMatchObject({ model: 'original-verifier', payload: {
        kind: 'problem-confirmation', subjectId: review!.id, candidateIdentity: revision,
      } });
      expect(calls[0]!.payload.evidence).toContainEqual({ ref: `${revision}:${testFile}`, content: candidateText });
      expect(calls[0]!.payload.evidence.find(item => item.ref === 'candidate-provenance')).toBeDefined();
      const evidence = calls[0]!.payload.evidence.find(item => item.ref === `verification-replay:${revision}`);
      expect(evidence).toBeDefined();
      expect(JSON.parse(evidence!.content)).toMatchObject({
        revision, requestedSelectors: [exactSelector], executedArgs: [exactSelector], exitCode: 1,
        output: expect.stringContaining('Candidate marker from the original test'),
      });
      await repository.load();
      expect(await repository.read(phase.id)).toMatchObject({
        problemReviews: [{ id: review!.id, reporterActorId: reporter.id, ticketIds: [], rounds: [
          review!.rounds[0],
          { verdict: { decision: 'dismissed', evidenceRefs: [evidence!.ref] } },
        ] }],
      });
      const resumed = new ProjectManagerIntakeService(repository, {
        reviewTicket: async () => { throw new Error('A retained verdict must never be resent'); },
        readProblemArtifacts: async () => { throw new Error('No new evidence round is authorized'); },
        retestProblem: async () => { throw new Error('No new replay is authorized'); },
      });
      await resumed.resume(phase.id);
      if (mode !== 'needs-evidence') await resumed.recheckDiagnosis(phase.id, review!.id);
    } finally {
      vi.restoreAllMocks();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['normal', 'debug'] as const)('composes the retained execution port and Actor model pool through real Run and %s attempt before the real Tool boundary', async mode => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-executor-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map(key => process.env[key]);
    const calls: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const draft = runtimePlan();
    draft.steps[0]!.tools = ['write_file'];
    const output = JSON.stringify({ thoughts: 'Deliver the assigned requirement artifacts through the real Tool boundary',
      bugResolutionPlan: 'Inspect the missing owned requirement artifacts, write the accepted specifications and paired test, then verify those exact outputs.',
      actions: draft.steps[0]!.outputs.map(artifact => ({ tool: 'write_file', args: { path: artifact,
        content: artifact.endsWith('.py') ? 'def test_current_requirement():\n    assert 1 + 1 == 2\n' : '# Accepted requirements\nCurrent requirement evidence.\n' } })),
      qualityAssessment: { completion: 1, upstreamAlignment: 1, metrics: {}, tolerance: { failedTests: 0, skippedTests: 0, warnings: 0 },
        evidence: draft.steps[0]!.outputs, unavailableMetrics: [], gaps: [], blockedBy: [] }, done: true });
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        const parsed = body ? JSON.parse(body) as { model: string; messages?: Array<{ role: string; content: string }> } : undefined;
        if (!parsed?.messages) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"data":[]}'); return; }
        calls.push({ model: parsed.model, messages: parsed.messages });
        const reply = calls.length === 1 ? output : JSON.stringify({ ...JSON.parse(output), actions: [] });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        response.end('data: [DONE]\n\n');
      });
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      process.env.XC_PATH = path.join(root, 'fallback-installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('.');
      const graph = materializeProjectGraph({ draft, topic: 'Deliver a small reporting utility.', projectName: 'runtime-executor' });
      const domainStep = graph.steps.find(candidate => candidate.type === 'REQUIREMENT_ANALYSIS')!;
      const actor = graph.actors.find(candidate => candidate.roleId === defaultRoleForStep(domainStep.type, draft.language))!;
      actor.modelPool = 'assigned';
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const phase = graph.phases[0]!;
      const verifier = graph.steps.find(candidate => candidate.type === 'FUNCTIONAL_TEST')!;
      const reporter = graph.actors.find(candidate => candidate.roleId === 'test-engineer')!;
      const ticket = mode === 'normal'
        ? graph.tickets.find(candidate => candidate.type === 'story' && candidate.stepId === domainStep.id)!
        : await new TicketWorkflow(repository).openBug({ creatorActorId: reporter.id, failedStep: verifier,
          targetStep: domainStep, verificationStep: verifier, kind: 'stage-execution', severity: 'high',
          message: 'The owned requirement artifacts are missing before CODE.', summary: 'Missing owned requirement artifacts.',
          category: 'contract', code: 'artifact_missing', retryable: true, switchProvider: false, correlationId: createObjectId(),
          ...bugContracts(verifier, domainStep, verifier, { category: 'contract', code: 'artifact_missing',
            artifactTargets: domainStep.outputs }) });
      const projection = projectExecutionPlan(draft, phase, graph.steps);
      const attempt: AttemptInput = { plan: projection.plan, executionStep: projection.byDomainStepId.get(domainStep.id)!,
        domainStep, ticket, mode, assignee: { actor, profile: roleProfile(actor.roleId) } };
      const actualRole = actor.roleId;
      const work = mode === 'debug' ? 'repair.debug' as const : stepWork(domainStep.type);
      const unexpectedExecution = vi.fn(async (): Promise<never> => { throw new Error('This pre-CODE wiring case must not run a sandbox process'); });
      const sandbox: Sandbox = { kind: 'subprocess', build: vi.fn(async () => ({ rebuilt: false, reason: 'Controlled local preparation' })),
        exec: unexpectedExecution, runProgram: unexpectedExecution, runTests: unexpectedExecution, installDeps: unexpectedExecution };
      vi.mocked(createSandbox).mockReturnValue(sandbox);
      const stop = new Error('Stop after retained execution, before orchestration and Domain delivery');
      const initialize = DomainAttemptRunner.prototype.initialize;
      vi.spyOn(DomainAttemptRunner.prototype, 'initialize').mockImplementation(async function (this: DomainAttemptRunner) {
        await initialize.call(this);
        const internal = this as unknown as {
          canonicalScope(): ExecutionScope;
          prepareWrites(scope: ExecutionScope, input: AttemptInput): Promise<{
            writeScope: AttemptWriteScope; blocked: Array<{ path: string; reason: string }>;
          }>;
          buildEnvironment(scope: ExecutionScope & { writeScope: AttemptWriteScope }, input: AttemptInput):
            Promise<{ executor: StepExecutor; tools: Tool[]; context: ToolContext; hints: string[] }>;
        };
        // Keep Run composition and the production environment/request invocation real. The surrounding
        // lifecycle is stopped here because this test checks wiring, not Step delivery.
        const scope = internal.canonicalScope();
        const { writeScope, blocked } = await internal.prepareWrites(scope, attempt);
        expect(blocked).toEqual([]);
        const environment = await internal.buildEnvironment({ ...scope, writeScope }, attempt);
        const executed = await environment.executor.run({ step: attempt.executionStep, role: actualRole, work,
          tools: environment.tools, ctx: environment.context, skillHints: environment.hints, baselineTestExecution: 'defer',
          baselineTestExecutionReason: mode === 'debug' ? 'source-delivery' : 'initial-pre-code',
          project: { intent: attempt.plan.intent, projectType: attempt.plan.projectType },
          ...(mode === 'debug' ? { debugContext: { bugTicketId: ticket.id, reason: 'The owned requirement artifacts are missing before CODE.',
            failureCategory: 'missing_output' as const,
            failureLog: 'Owned artifacts have not been written.', repairRequired: true } } : {}) });
        expect(executed.success, JSON.stringify(executed)).toBe(true);
        throw stop;
      });
      const planPath = container.control.abs('plan.P1.json');
      await new FilePlanStore().savePlan(planPath, draft);
      const configPath = await writeConfig(root, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
      const configuration = YAML.parse(await fs.readFile(configPath, 'utf8'));
      configuration.locale = 'en';
      configuration.prompt_translate = 'off';
      configuration.llm.providers.assigned = { ...configuration.llm.providers.local, model: 'assigned-actor-model' };
      configuration.llm.pools.assigned = ['assigned'];
      await fs.writeFile(configPath, YAML.stringify(configuration));
      const result = await runExecute({ workspace: container.root, planPath, configPath,
        debugWikiPath: path.join(root, 'configured-installation', 'debug-wiki'), io: silentRuntimeIO, recordReplayMode: 'off' });
      expect(result).toMatchObject({ status: 'error', exitCode: 5, message: stop.message });
      expect(calls).toHaveLength(2);
      expect(calls.map(call => call.model)).toEqual(['assigned-actor-model', 'assigned-actor-model']);
      expect(unexpectedExecution).not.toHaveBeenCalled();
      for (const artifact of attempt.executionStep.outputs) expect(await workspace.exists(artifact)).toBe(true);
      const events = (await container.state.readFile('audit/audit.jsonl')).split('\n').filter(line => line.trim())
        .map(line => JSON.parse(line) as { messageId?: string; data?: Record<string, unknown> });
      const retained = events.find(event => event.messageId === 'llm.business_request_input')?.data?.input as BusinessRequestInput;
      expect(retained.owner).toMatchObject({ kind: 'step-execution', projectId: graph.project.id, phaseId: phase.id,
        stepId: domainStep.id, ticketId: ticket.id, role: actualRole, roleVersion: actor.roleVersion, work,
        actorId: actor.id, modelPool: 'assigned', inheritFallbacks: false, allowedProviders: ['assigned'] });
      expect(events.filter(event => event.messageId === 'llm.provider_response')).toEqual(expect.arrayContaining([
        expect.objectContaining({ data: expect.objectContaining({ provider: 'assigned', role: actualRole }) }),
      ]));
      expect(events.some(event => event.messageId === 'llm.execution_turn_judgement')).toBe(true);
      // The Rule block leads the request, starting from the base segment's level definitions.
      expect(calls[0]!.messages[0]!.content).toContain('[0x00000001] ');
      expect(calls[0]!.messages[0]!.content).toContain('Design Step: your deliverable');
      if (mode === 'debug') expect(calls[0]!.messages[0]!.content).toContain('record downstream obligations');
      // The pinned selection read the request facts from the retained payload (revision 11.4).
      const [snapshotFile] = await fs.readdir(container.state.abs('rules', 'requests', 'snapshots'));
      const pinned = JSON.parse(await container.state.readFile(`rules/requests/snapshots/${snapshotFile}`)) as { context: Record<string, unknown> };
      expect(pinned.context).toMatchObject({
        intent: attempt.plan.intent, projectType: attempt.plan.projectType,
        // Declared outputs and the grants Runtime adds: the fixture directory reaches the context only
        // through the executor's allowed writes, never through the Step's outputs.
        writablePaths: expect.arrayContaining([...attempt.executionStep.outputs, 'tests/fixtures/']),
        tools: expect.arrayContaining([expect.any(String)]),
        ...(mode === 'debug' ? { failureCategory: 'missing_output' } : {}),
      });
      if (mode !== 'debug') expect(pinned.context).not.toHaveProperty('failureCategory');
    } finally {
      vi.restoreAllMocks();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('loads installation seeds and the container project tier through the real attempt runner', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-wiki-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map((key) => process.env[key]);
    try {
      // A removed injection must never fall back to writing into the checkout or a user's Wiki.
      process.env.XC_PATH = path.join(root, 'fallback-installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('.');
      const draft = runtimePlan();
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(materializeProjectGraph({
        draft, topic: 'Deliver a small reporting utility.', projectName: 'runtime-wiki',
      }));
      const planPath = container.control.abs('plan.P1.json');
      await new FilePlanStore().savePlan(planPath, draft);
      const configPath = await writeConfig(root);
      const debugWikiPath = path.join(root, 'configured-installation', 'debug-wiki');
      const stop = new Error('Stop after real attempt initialization for the Wiki wiring test.');
      const unexpectedExecution = vi.fn(async (): Promise<never> => {
        throw new Error('This initialization test must not execute project work.');
      });
      const sandbox: Sandbox = {
        kind: 'subprocess',
        build: vi.fn(async () => ({ rebuilt: false, reason: 'Installation is outside this test.' })),
        exec: unexpectedExecution,
        runProgram: unexpectedExecution,
        runTests: unexpectedExecution,
        installDeps: unexpectedExecution,
      };
      vi.mocked(createSandbox).mockReturnValue(sandbox);
      const wikiLoad = vi.spyOn(FileDebugWiki.prototype, 'load');
      const originalInitialize = DomainAttemptRunner.prototype.initialize;
      const initialize = vi.spyOn(DomainAttemptRunner.prototype, 'initialize')
        .mockImplementation(async function (this: DomainAttemptRunner) {
          await originalInitialize.call(this);
          throw stop;
        });
      const run = vi.spyOn(DomainAttemptRunner.prototype, 'run').mockImplementation(unexpectedExecution);

      const result = await runExecute({
        workspace: container.root, planPath, configPath, debugWikiPath,
        io: silentRuntimeIO, recordReplayMode: 'off',
      });

      expect(result).toMatchObject({ status: 'error', exitCode: 5, message: stop.message });
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(wikiLoad).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
      expect(unexpectedExecution).not.toHaveBeenCalled();
      const index = JSON.parse(await fs.readFile(path.join(debugWikiPath, 'index.json'), 'utf8')) as {
        version: number; root: string; layers: Record<string, { entries: number; writable: boolean }>;
      };
      expect(index).toMatchObject({ version: 2, root: debugWikiPath });
      for (const layer of ['system', 'agent']) {
        expect(index.layers[layer]?.entries).toBeGreaterThan(0);
        expect((await fs.readdir(path.join(debugWikiPath, 'wiki', layer))).length).toBeGreaterThan(0);
      }
      expect(index.layers.project).toMatchObject({ entries: 0, writable: true });
      expect(await fs.readdir(container.state.abs('debug-wiki/wiki/project'))).toEqual([]);
      expect(await fs.readFile(path.join(debugWikiPath, 'log.md'), 'utf8')).toContain('#');
      expect(await workspace.exists('.xcompiler/debug-wiki')).toBe(false);
      await expect(fs.stat(path.join(root, 'fallback-installation', '.xcompiler', 'debug-wiki')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.restoreAllMocks();
      envKeys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('Runtime preserves the Phase checkpoint across orchestration outcomes', () => {
  it.each(['role-default', 'actor-override-with-disabled-default', 'prompt-translation'] as const)(
    'retains the next Phase decomposition under the canonical Project at the actual run boundary (%s)', async mode => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-next-phase-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map(key => process.env[key]);
    const calls: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const nextPlan = runtimePlan('P2');
    const reply = JSON.stringify({ dependencies: nextPlan.dependencies, architectureModules: nextPlan.architectureModules, steps: nextPlan.steps });
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        const parsed = body ? JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string }> } : undefined;
        if (!parsed?.messages) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"data":[]}'); return; }
        calls.push(parsed);
        // With prompt translation on, the topic reaches the planner through a translation request first.
        const content = isTranslation(parsed) ? JSON.stringify({ translations: (JSON.parse(parsed.messages.at(-1)!.content) as { texts: string[] })
          .texts.map((text) => `⟦en⟧${text}`) }) : reply;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        response.end('data: [DONE]\n\n');
      });
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      process.env.XC_PATH = path.join(root, 'fallback-installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('.');
      const plan = runtimePlan();
      plan.complexityAssessment = { level: 'moderate', rationale: 'Core followed by presentation polish.', splitRecommended: true, userForcedPhaseSplit: false };
      plan.implementationPhases.push({ ...nextPlan.implementationPhases[0]!, status: 'planned', dependsOn: ['P1'] });
      const graph = materializeProjectGraph({ draft: plan, topic: 'Deliver a small reporting utility.', projectName: 'runtime-next-phase' });
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const plannerActor = mode === 'actor-override-with-disabled-default'
        ? (await new RoleRegistry(repository).ensureOperationActor(graph.project.id, 'plan.decompose')).actor
        : undefined;
      if (plannerActor) await repository.update(reviseActor(plannerActor, { modelPool: 'assigned-planner' }), plannerActor.state);
      const planPath = container.control.abs('plan.P1.json');
      const phasePlanPath = container.control.abs('phasePlan.json');
      const store = new FilePlanStore();
      const checkpoint = buildPhasePlanFromCurrentPlan({ plan, phasePlanPath, currentPlanPath: planPath });
      await store.savePlan(planPath, plan);
      await store.savePhasePlan(phasePlanPath, checkpoint);
      const unexpectedExecution = vi.fn(async (): Promise<never> => { throw new Error('This wiring fixture must not execute project commands.'); });
      vi.mocked(createSandbox).mockReturnValue({ kind: 'subprocess',
        build: vi.fn(async () => ({ rebuilt: false, reason: 'Installation is outside this wiring fixture.' })),
        exec: unexpectedExecution, runProgram: unexpectedExecution, runTests: unexpectedExecution, installDeps: unexpectedExecution });
      const run = vi.spyOn(ProjectOrchestrator.prototype, 'run').mockImplementation(async phaseId => ({ phaseId, totalSteps: 8, executedSteps: 8 }));
      const stop = new Error('Stop after retained next-Phase preparation.');
      const report = vi.spyOn(deliveryListings, 'collectDeliveryListing').mockRejectedValue(stop);
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const configPath = await writeConfig(root, url);
      if (mode === 'prompt-translation') {
        const configuration = YAML.parse(await fs.readFile(configPath, 'utf8'));
        configuration.prompt_translate = 'on';
        await fs.writeFile(configPath, YAML.stringify(configuration));
      }
      if (plannerActor) {
        const configuration = YAML.parse(await fs.readFile(configPath, 'utf8'));
        configuration.llm.providers.assignedPlanner = { ...configuration.llm.providers.local, model: 'registered-planner-model' };
        configuration.llm.pools['assigned-planner'] = ['assignedPlanner'];
        configuration.llm.fallbacks = [];
        await fs.writeFile(configPath, YAML.stringify(configuration));
        await fs.writeFile(path.join(root, LLM_USER_SCORES_FILE), 'local: 0\nassignedPlanner: 1\n');
      }
      const result = await runExecute({ workspace: container.root, planPath: phasePlanPath,
        configPath, debugWikiPath: path.join(root, 'configured-installation', 'debug-wiki'),
        io: silentRuntimeIO, recordReplayMode: 'off' });
      expect(result).toMatchObject({ status: 'error', exitCode: 5, message: stop.message });
      expect(run).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledTimes(1);
      expect(unexpectedExecution).not.toHaveBeenCalled();
      const planning = calls.filter((call) => !isTranslation(call));
      expect(planning).toHaveLength(1);
      expect(calls.length - planning.length).toBe(mode === 'prompt-translation' ? 1 : 0);
      expect(planning[0]!.model).toBe(plannerActor ? 'registered-planner-model' : 'initialization-only');
      const events = (await container.state.readFile('audit/audit.jsonl')).split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as { messageId?: string; data?: { input?: BusinessRequestInput } });
      const original = events.find(event => event.messageId === 'llm.business_request_input'
        && event.data!.input!.auditContext?.kind === 'planning-phase-decomposition')!.data!.input!;
      expect(original.owner).toMatchObject({ kind: 'project-planning-operation', operation: 'phase-decomposition',
        projectId: graph.project.id, actorId: plannerActor?.id ?? expect.any(String), role: 'planner',
        roleVersion: plannerActor?.roleVersion ?? roleProfile('planner').version, work: 'plan.decompose',
        modelPool: plannerActor ? 'assigned-planner' : 'planning', inheritFallbacks: !plannerActor,
        allowedProviders: [plannerActor ? 'assignedPlanner' : 'local'] });
      expect(original.owner).not.toHaveProperty('phaseId');
      expect(original.auditContext).toMatchObject({ kind: 'planning-phase-decomposition', phaseId: 'P2', parseContext: { language: 'python', intent: 'feature' } });
      expect(original.messages).toEqual(planning[0]!.messages.slice(1));
      if (mode === 'prompt-translation') {
        // The planner reads English: its template and Rules, and the topic as translated for it.
        expect(original.auditContext).toMatchObject({ locale: 'en', outputLocale: 'zh',
          parseContext: { rawRequirement: expect.stringMatching(/^⟦en⟧/u) } });
        expect(planning[0]!.messages[0]!.content).toContain('deliverables (documents, reports and commit messages) in Simplified Chinese');
      }
      expect(events.filter(event => event.messageId === 'llm.phase_decomposition_judgement')).toHaveLength(1);
      expect(events.filter(event => event.messageId === 'execute.phase_prepared')).toHaveLength(1);
      const restored = await store.loadPlanTarget(phasePlanPath);
      expect(restored.plan.phaseId).toBe('P2');
      expect(restored.plan.steps.every(step => step.iterationId === 'P2')).toBe(true);
    } finally {
      setPromptTranslation(false);
      vi.restoreAllMocks();
      envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['complete', 'failed'] as const)('persists the expected checkpoint for %s work', async (outcome) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-checkpoint-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map((key) => process.env[key]);
    try {
      process.env.XC_PATH = path.join(root, 'fallback-installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('.');
      const plan = runtimePlan();
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(materializeProjectGraph({
        draft: plan, topic: 'Deliver a small reporting utility.', projectName: 'runtime-checkpoint',
      }));
      const planPath = container.control.abs('plan.P1.json');
      const phasePlanPath = container.control.abs('phasePlan.json');
      const store = new FilePlanStore();
      const checkpoint = buildPhasePlanFromCurrentPlan({ plan, phasePlanPath, currentPlanPath: planPath });
      await store.savePlan(planPath, plan);
      await store.savePhasePlan(phasePlanPath, checkpoint);
      const originalCheckpoint = await fs.readFile(phasePlanPath, 'utf8');
      const unexpectedExecution = vi.fn(async (): Promise<never> => {
        throw new Error('Checkpoint wiring must not execute project commands.');
      });
      vi.mocked(createSandbox).mockReturnValue({
        kind: 'subprocess',
        build: vi.fn(async () => ({ rebuilt: false, reason: 'Installation is outside this test.' })),
        exec: unexpectedExecution, runProgram: unexpectedExecution,
        runTests: unexpectedExecution, installDeps: unexpectedExecution,
      });
      // Supply the typed workflow outcome, then exercise real Runtime -> PhaseProgression -> store
      // wiring. This fixture does not claim that the Project's complete lifecycle has executed.
      const run = vi.spyOn(ProjectOrchestrator.prototype, 'run').mockImplementation(async (phaseId) => ({
        phaseId,
        totalSteps: 8,
        executedSteps: outcome === 'complete' ? 8 : 3,
        ...(outcome === 'failed' ? { failedStepId: 'S004', failureReason: 'Controlled workflow failure.' } : {}),
      }));
      const stop = new Error('Stop at the delivery listing after the checkpoint boundary.');
      const report = vi.spyOn(deliveryListings, 'collectDeliveryListing').mockRejectedValue(stop);

      const result = await runExecute({
        workspace: container.root, planPath: phasePlanPath, configPath: await writeConfig(root),
        debugWikiPath: path.join(root, 'configured-installation', 'debug-wiki'),
        io: silentRuntimeIO, recordReplayMode: 'off',
      });

      expect(run).toHaveBeenCalledTimes(1);
      expect(unexpectedExecution).not.toHaveBeenCalled();
      const restored = await new FilePlanStore().loadPhasePlan(phasePlanPath);
      const events = (await container.state.readFile('audit/audit.jsonl')).trim().split('\n')
        .map((line) => JSON.parse(line) as { messageId?: string });
      const completions = events.filter((event) => event.messageId === 'execute.phase_completed');
      if (outcome === 'complete') {
        expect(result).toMatchObject({ status: 'error', exitCode: 5, message: stop.message });
        expect(report).toHaveBeenCalledTimes(1);
        expect(restored.phases.map((phase) => [phase.id, phase.status])).toEqual([['P1', 'complete']]);
        expect(completions).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ status: 'failed', exitCode: 4, engine: { failedStepId: 'S004' } });
        expect(report).not.toHaveBeenCalled();
        expect(restored).toEqual(checkpoint);
        expect(await fs.readFile(phasePlanPath, 'utf8')).toBe(originalCheckpoint);
        expect(completions).toEqual([]);
      }
      expect(await workspace.exists('phasePlan.json')).toBe(false);
      expect(await workspace.exists('plan.P1.json')).toBe(false);
    } finally {
      vi.restoreAllMocks();
      envKeys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('a Runtime permission the run cannot proceed without', () => {
  it('reports a denial as a decision with its way forward, not as an unhandled error with a stack', async () => {
    // A denied Runtime permission surfaced as "Unhandled error: permission denied for ..."
    // followed by a stack trace — a defect's presentation for what was the user's own choice.
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-runtime-denied-')));
    const envKeys = ['XC_PATH', 'XCOMPILER_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map((key) => process.env[key]);
    try {
      process.env.XC_PATH = path.join(root, 'installation');
      process.env.XCOMPILER_PATH = process.env.XC_PATH;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      await container.canonical().workspace.ensure('.');
      const draft = runtimePlan();
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(materializeProjectGraph({
        draft, topic: 'Deliver a small reporting utility.', projectName: 'runtime-denied',
      }));
      const planPath = container.control.abs('plan.P1.json');
      await new FilePlanStore().savePlan(planPath, draft);
      const unexpectedExecution = vi.fn(async (): Promise<never> => {
        throw new Error('A denied run must not execute project work.');
      });
      vi.mocked(createSandbox).mockReturnValue({
        kind: 'subprocess', build: vi.fn(async () => ({ rebuilt: false, reason: 'Installation is outside this test.' })),
        exec: unexpectedExecution,
        runProgram: unexpectedExecution, runTests: unexpectedExecution, installDeps: unexpectedExecution,
      });
      const logs: Array<{ level: string; message: string }> = [];
      const result = await runExecute({
        workspace: container.root, planPath, configPath: await writeConfig(root),
        debugWikiPath: path.join(root, 'debug-wiki'), recordReplayMode: 'off',
        io: {
          ...silentRuntimeIO,
          permissionPolicy: 'deny',
          emit: (event) => { if (event.type === 'log') logs.push({ level: event.level, message: event.message }); },
        },
      });

      expect(result).toMatchObject({ status: 'error', exitCode: 5 });
      const errors = logs.filter((log) => log.level === 'error').map((log) => log.message).join('\n');
      // Which non-skippable permission is asked first is not this test's concern; naming it is.
      expect(errors).toMatch(/Runtime permission policy denied (?:git_operation|install_dependency)/u);
      expect(errors).toContain('--permission-mode auto');
      expect(errors).not.toMatch(/Unhandled error|未处理错误/u);
      expect(logs.some((log) => log.level === 'dim' && /\n\s+at /u.test(log.message))).toBe(false);
      expect(unexpectedExecution).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

function isTranslation(call: { messages: Array<{ content: string }> }): boolean {
  return call.messages.some((message) => message.content.includes('You translate text exchanged between a user and the models'));
}

async function writeConfig(root: string, baseUrl = 'http://127.0.0.1:1/v1'): Promise<string> {
  const config = YAML.parse(await fs.readFile(path.resolve('config.example.yaml'), 'utf8')) as {
    llm: { providers: Record<string, unknown>; pools: Record<string, string[]> };
  };
  config.llm.providers = {
    local: {
      type: 'openai', api_key: '', base_url: baseUrl, model: 'initialization-only',
      context_window: '128K', connect_timeout_ms: 1_000, request_timeout_ms: 1_000,
      stream_first_token_timeout_ms: 1_000, stream_idle_timeout_ms: 1_000,
    },
  };
  config.llm.pools = Object.fromEntries(DEFAULT_MODEL_POOLS.map((role) => [role, ['local']]));
  const configPath = path.join(root, 'config.yaml');
  await fs.writeFile(configPath, YAML.stringify(config));
  return configPath;
}

function runtimePlan(iterationId = 'P1') {
  const baseline = (kind: string) => `tests/test_${kind}_${iterationId.toLowerCase()}.py`;
  const doc = (phase: Phase) => phaseDocForIteration(phase, iterationId)!;
  const testPlan = (phase: Phase) => testPlanDocForIteration(phase, iterationId)!;
  const specifications: Array<{ phase: Phase; outputs: string[]; inputs?: string[] }> = [
    { phase: 'REQUIREMENT_ANALYSIS', outputs: [doc('REQUIREMENT_ANALYSIS'), testPlan('FUNCTIONAL_TEST'), baseline('functional')] },
    { phase: 'HIGH_LEVEL_DESIGN', outputs: [doc('HIGH_LEVEL_DESIGN'), testPlan('MODULE_TEST'), baseline('module')] },
    { phase: 'DETAILED_DESIGN', outputs: [doc('DETAILED_DESIGN'), testPlan('INTEGRATION_TEST'), baseline('integration')] },
    { phase: 'CODE', outputs: ['src/main.py', testPlan('UNIT_TEST'), baseline('unit')] },
    { phase: 'UNIT_TEST', outputs: [doc('UNIT_TEST')], inputs: [baseline('unit')] },
    { phase: 'INTEGRATION_TEST', outputs: [doc('INTEGRATION_TEST')], inputs: [baseline('integration')] },
    { phase: 'MODULE_TEST', outputs: [doc('MODULE_TEST')], inputs: [baseline('module')] },
    { phase: 'FUNCTIONAL_TEST', outputs: [...deliveryDocsForIteration('application', iterationId)], inputs: [baseline('functional')] },
  ];
  return buildPlan({
    requirementDigest: 'Deliver a small reporting utility.',
    globalPrompt: 'Preserve the utility contract.',
    projectType: 'application',
    complexityAssessment: {
      level: 'simple', rationale: 'One utility iteration.', splitRecommended: false, userForcedPhaseSplit: false,
    },
    implementationPhases: [{
      id: iterationId, title: 'Core', objective: 'Deliver the utility.', status: 'current',
      scope: ['Core utility'], deliverables: ['Working utility'], dependsOn: [],
      verificationGate: {
        summary: 'The utility runs.', checks: ['python -m pytest'], failurePolicy: 'Return findings to the owner.',
      },
      deliveryGate: {
        ...phaseDeliveryGate(iterationId),
        scenarios: [{
          name: 'primary-flow', description: 'Run the utility.', operation: 'Execute the utility.',
          environment: 'live', expected: 'The command succeeds.',
          execution: { command: 'python', args: ['src/main.py'] },
        }],
      },
    }],
    dependencies: ['pytest'],
    steps: specifications.map((specification, index) => ({
      ...specification,
      id: `S${String(index + 1).padStart(3, '0')}`, iterationId,
      title: `${specification.phase} deliverables`, description: `Complete ${specification.phase}.`,
      systemPrompt: 'Complete this Step scope and verify its owned deliverables.', tools: [],
      inputs: specification.inputs ?? [],
      dependsOn: index === 0 ? [] : [`S${String(index).padStart(3, '0')}`],
      acceptance: 'The declared deliverables pass their checks.', maxAttempts: 3,
    })),
  }, { language: 'python', intent: 'feature' });
}
